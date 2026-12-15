# Meetings

Send a Rakazo bot to Zoom, Google Meet, or a Microsoft Teams work meeting. After the call, you can ask the bot what was discussed and download a speaker-labeled transcript.

## Transcribe an in-person meeting

1. Open a direct chat with the bot. Select **Meetings → Record meeting** on web or desktop, or **… → Record meeting** on mobile.
2. Check who can see the chat and get everyone’s permission. Select **Start recording** and wait for the saved duration to advance. On iOS and Android you can then lock the phone or switch apps. Android shows an ongoing recording notification. On web and desktop, keep the recording screen open. Web recording requires HTTPS or localhost, microphone access, IndexedDB and Web Locks.
3. Watch the saved duration. It advances when audio is written to this device. Your configured voice provider receives audio in roughly ten-second sections for transcription. Text appears as each section finishes.
4. Select **Stop and save**. Review the completed transcript, then choose **Send transcript** to share it with the bot. You can also keep it for later. Sending keeps the local audio.

On mobile, the microphone saves audio independently of live captions. Captions can catch up when you return. Keep the recorder open inside Rakazo. Leaving that screen, starting a call, or force-quitting can interrupt recording.

If transcription pauses, recording can continue offline. Choose **Retry transcription** when your connection or provider is back. To recover after an interruption, reopen **Record meeting** for the same bot on the same device and select the date under **Saved on this device**. Retry fills in missing sections. You can also export a WAV file without transcription.

To export or delete audio after losing access to a chat, open **Meeting recordings** in your account settings (Profile on mobile). This list is for the signed-in account on this device. It cannot send transcripts or request transcription. Close an open recording before managing it elsewhere.

Allow about 173 MB per hour. Only audio already saved can be recovered after a crash. Export important recordings before clearing site data, uninstalling the app, or changing devices. Deleting a local recording removes its local transcript too. Messages already sent remain in the chat.

## Send a bot to a meeting

1. Open a direct chat with the bot. On web or desktop, select **Meetings** in the chat header.
   On mobile, tap the bot's name in the chat header to open its profile, then tap **Meetings**.
2. Get permission to record and share the transcript with the Space. Paste the attendee link into **Meeting link** and select **Join meeting**.
3. Admit the bot from the waiting room and grant capture permission if the meeting platform prompts you.

On Rakazo's hosted service, participants see the Rakazo logo and the bot's name on its camera tile. The bot leaves automatically after everyone else leaves. Select **Leave meeting** in Rakazo to remove it sooner.

## Ask about the call and find the transcript

When the call ends, the bot can acknowledge it in chat while it waits for the transcript. Once the transcript is ready, ask the bot in the same chat. For example, ask “What did we decide?” or “Who is following up on the demo?”

Everyone in the Space can open the shared text file in **Artifacts**, filtered by the bot. The person who sent the bot can also open **Meetings** → **View transcript** or delete the original transcript and its file there. To publish an older private transcript, open it and select **Share transcript with Space**.

## Schedule a bot from your calendar

If **Auto-join** is available under **Meetings**, connect Google Calendar and select a meeting or its recurring series. Admit the bot if the meeting platform prompts you.

For your own deployment, see [Meeting bot setup](./self-host-meetings.md).
