import { parseModelFallbackFailure, providerRejection, splitSentences } from "@rakazo/core";
import { LIVE_VOICE_DELEGATION_REPLIES, LIVE_VOICE_TOOL_REPLIES } from "./live-voice.prompt.js";

/** One result has to fit the 500 tokens the model takes at once, in any language. */
const MAX_SPOKEN_CHARS = 1_000;

/** Something to tell the caller about the work behind one delegation. */
export type LiveVoiceNews =
  /** `late` is the result of work the caller was already told is under way; `request` their words. */
  | { kind: "answer"; text: string; late: boolean; request: string }
  /** The bot handed work to subagents, whose results come later; `text` is what it said to that. */
  | { kind: "started"; text: string }
  /** What the bot wrote to the caller while it goes on with the work. */
  | { kind: "aside"; text: string }
  /** The words joined work under way, whose answer comes with a newer delegation. */
  | { kind: "joined" }
  | { kind: "failed"; billing?: "primary" | "backup" }
  | { kind: "needs_user" | "long" | "queued" | "unreachable" };

/** Only pass a classification to the live model, never provider diagnostics. */
export function liveVoiceFailure(error: string | null): LiveVoiceNews {
  if (error) {
    const fallback = parseModelFallbackFailure(error);
    if (providerRejection(fallback?.primaryError ?? error).status === 402)
      return { kind: "failed", billing: "primary" };
    if (
      fallback?.backups.some(
        (b) => b.status === "failed" && providerRejection(b.reason).status === 402,
      )
    )
      return { kind: "failed", billing: "backup" };
  }
  return { kind: "failed" };
}

/** The bot's answer as plain sentences that fit one spoken result. */
function spokenAnswer(text: string, cut = false): string {
  let spoken = "";
  for (const sentence of splitSentences(text)) {
    if (spoken.length + sentence.length > MAX_SPOKEN_CHARS) {
      spoken ||= sentence.slice(0, MAX_SPOKEN_CHARS);
      cut = true;
      break;
    }
    spoken = spoken ? `${spoken} ${sentence}` : sentence;
  }
  if (!spoken) return LIVE_VOICE_TOOL_REPLIES.done;
  return cut ? `${spoken} ${LIVE_VOICE_DELEGATION_REPLIES.restInChat}` : spoken;
}

/** Skip only the generic progress notice. Even a short reply may contain an answer. */
export function repeatsLiveModel(news: LiveVoiceNews, acknowledged: boolean): boolean {
  return news.kind === "started" && acknowledged && !news.text.trim();
}

/** Whether the news replies to what the caller said last, and so does not wait for a lull. */
export function repliesToCaller(news: LiveVoiceNews): boolean {
  if (news.kind === "answer") return !news.late;
  return news.kind === "started" || news.kind === "aside";
}

/** The text the live model gets for a piece of news. */
export function liveVoiceNewsText(news: LiveVoiceNews): string {
  switch (news.kind) {
    case "answer": {
      if (!news.late) return spokenAnswer(news.text);
      // A result turn opens with what is meant to be heard; its details stay in the chat.
      const [opening = "", ...details] = news.text.trim().split(/\n\s*\n/);
      return spokenAnswer(opening, details.length > 0);
    }
    case "started":
      return news.text ? spokenAnswer(news.text) : LIVE_VOICE_TOOL_REPLIES.stillWorking;
    case "aside":
      return spokenAnswer(news.text);
    case "joined":
      return LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking;
    case "needs_user":
      return LIVE_VOICE_TOOL_REPLIES.needsApproval;
    case "long":
      return LIVE_VOICE_TOOL_REPLIES.stillWorking;
    case "failed":
      if (news.billing === "backup") return LIVE_VOICE_TOOL_REPLIES.backupBilling;
      if (news.billing === "primary") return LIVE_VOICE_TOOL_REPLIES.modelBilling;
      return LIVE_VOICE_TOOL_REPLIES.actionFailed;
    case "queued":
      return LIVE_VOICE_TOOL_REPLIES.queued;
    case "unreachable":
      return LIVE_VOICE_TOOL_REPLIES.sentToChat;
  }
}
