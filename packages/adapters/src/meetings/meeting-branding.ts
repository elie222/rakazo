const DEFAULT_BOT_NAME_SUFFIX = " · Rakazo";
const DEFAULT_RECORDING_NOTICE = "Rakazo is capturing audio to create a meeting transcript.";
const LIVE_VOICE_NOTICE =
  "It also processes speech in real time with AI services and may reply aloud when addressed by name.";
const MAX_BOT_NAME_LENGTH = 100;
const MAX_BOT_NAME_SUFFIX_LENGTH = 50;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Truncates to at most `maxUnits` UTF-16 code units without splitting a grapheme cluster. */
function truncateGraphemes(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    if (out.length + segment.length > maxUnits) break;
    out += segment;
  }
  return out;
}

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
  const normalized = normalizeBotNameSuffix(source.MEETING_BOT_NAME_SUFFIX);
  if (!normalized) return truncateGraphemes(botName, MAX_BOT_NAME_LENGTH);
  const suffix = truncateGraphemes(normalized, MAX_BOT_NAME_SUFFIX_LENGTH);
  const maxBaseLength = Math.max(0, MAX_BOT_NAME_LENGTH - suffix.length);
  return `${truncateGraphemes(botName, maxBaseLength)}${suffix}`;
}

/** Formats the join-time chat notice, preserving live-voice disclosure when enabled. */
export function meetingRecordingNotice(liveVoice: boolean, source = process.env): string {
  const raw = source.MEETING_RECORDING_NOTICE;
  const base = raw === undefined ? DEFAULT_RECORDING_NOTICE : raw.trim();
  if (!liveVoice) return base;
  return base ? `${base} ${LIVE_VOICE_NOTICE}` : LIVE_VOICE_NOTICE;
}
