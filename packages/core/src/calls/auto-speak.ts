import type { ThreadMessage } from "@rakazo/contracts";
import { isRunWorking } from "../runs/run-state.js";
import { speechFromMessage } from "./speech-text.js";

export type AutoSpeakMessage = Pick<ThreadMessage, "id" | "blocks" | "externalChat"> & {
  role: string;
};

export type AutoSpeakDecision =
  | { action: "seed"; messageId: string | null }
  | { action: "wait" }
  | { action: "speak"; messageId: string; text: string };

/** Same speak-on-finish gate as web Shell: skip history, wait out in-flight runs. */
export function nextAutoSpeakAction(input: {
  botId: string;
  autoSpeak: boolean;
  /** An active call owns the speaker; replies only seed while it lasts. */
  callActive: boolean;
  focused: boolean;
  snapshotReady: boolean;
  lastSpokenBotId: string | null;
  lastSpokenMessageId: string | null;
  runStatus?: string | null;
  activeRuns?: ReadonlyArray<{ status: string }>;
  messages: ReadonlyArray<AutoSpeakMessage>;
}): AutoSpeakDecision {
  if (!input.snapshotReady) return { action: "wait" };
  const lastBot = input.messages.findLast(
    (message) =>
      message.role === "bot" &&
      !message.id.startsWith("progress:") &&
      !message.id.startsWith("subagent:"),
  );
  const lastBotId = lastBot?.id ?? null;
  if (input.lastSpokenBotId !== input.botId) {
    return { action: "seed", messageId: lastBotId };
  }
  // An active call owns the speaker: seed before the run and focus gates, so a
  // reply that streams during the call stays unspoken once the call ends.
  if (input.callActive || !input.autoSpeak) {
    return { action: "seed", messageId: lastBotId };
  }
  if (!input.focused) return { action: "wait" };
  if (
    isRunWorking(input.runStatus) ||
    input.activeRuns?.some(({ status }) => isRunWorking(status))
  ) {
    return { action: "wait" };
  }
  if (!lastBot || lastBot.id === input.lastSpokenMessageId) return { action: "wait" };
  const text = speechFromMessage(lastBot).trim();
  if (!text) return { action: "seed", messageId: lastBot.id };
  return { action: "speak", messageId: lastBot.id, text };
}
