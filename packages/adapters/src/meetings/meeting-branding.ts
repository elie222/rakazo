const DEFAULT_BOT_NAME_SUFFIX = " · Rakazo";
const DEFAULT_RECORDING_NOTICE = "Rakazo is capturing audio to create a meeting transcript.";
const LIVE_VOICE_NOTICE =
  "It also processes speech in real time with AI services and may reply aloud when addressed by name.";
const MAX_BOT_NAME_LENGTH = 100;

function normalizeBotNameSuffix(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_BOT_NAME_SUFFIX;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (raw.startsWith(" ")) return raw.trimEnd();
  if (trimmed.startsWith("·")) return ` ${trimmed}`;
  return ` · ${trimmed}`;
}

/** Formats the meeting participant display name within the 100-character provider limit. */
export function meetingBotName(botName: string, source = process.env): string {
  const suffix = normalizeBotNameSuffix(source.MEETING_BOT_NAME_SUFFIX);
  if (!suffix) return botName.slice(0, MAX_BOT_NAME_LENGTH);
  const maxBaseLength = Math.max(0, MAX_BOT_NAME_LENGTH - suffix.length);
  return `${botName.slice(0, maxBaseLength)}${suffix.slice(0, MAX_BOT_NAME_LENGTH)}`;
}

/** Formats the join-time chat notice, preserving live-voice disclosure when enabled. */
export function meetingRecordingNotice(liveVoice: boolean, source = process.env): string {
  const raw = source.MEETING_RECORDING_NOTICE;
  const base = raw === undefined ? DEFAULT_RECORDING_NOTICE : raw.trim();
  if (!liveVoice) return base;
  return base ? `${base} ${LIVE_VOICE_NOTICE}` : LIVE_VOICE_NOTICE;
}
