import type { MessageBlock, ReplyMode } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  isBackgroundRunTrigger,
  isConversationalRun,
} from "@rakazo/core";
import { messageUserMaxLength } from "../lifecycle/user-progress.js";
import { NO_RESPONSE } from "./silent-reply.js";

export function longWorkProgressGuidance(maxLength = messageUserMaxLength()): string {
  return `Send progress updates only when the work will take minutes, such as long computer tasks or multi-step jobs, never for quick replies or to announce that you are starting. Once you are working in a browser or on a desktop on a task that will take a few minutes, tell the person right away with message_user that it will take a while. Send at most a few brief updates, not one per tool call. message_user is cut off at ${maxLength} characters: put the complete final answer in your normal reply, never in message_user, and never assume an update already delivered it.`;
}

const LONG_AS_PAGE =
  "Something long they asked for, such as a trip plan or a comparison, goes on a page with save_page, and you text what it holds; a short draft or list goes in a message whole.";
const LONG_AS_MESSAGES =
  "Something long they asked for, such as a draft or a plan, may be longer; send its parts, such as each day of a plan, as separate messages.";

const TEAMMATE_PROGRESS_GUIDANCE =
  "Send progress updates only when the work will take minutes, never to announce that you are starting.";

export function messagesModeReplyGuidance(): string {
  return `Reply like a text message: one to three short sentences, with no headings. Open with the answer in bold, then a short explanation in a new paragraph if needed. Write like a real text. Put each separate point in its own short chunk, with a blank line between them. Never send one solid paragraph. Talk like a warm, clear friend: plain words, contractions, natural tone. Use one idea per sentence, and only hedge when there's real doubt. Skip generic acknowledgements. Leave out what they didn't ask for and offer more instead of writing it. ${LONG_AS_PAGE} To send more than one message, call message_user for each but the last, which is your final text after your last tool call. Never repeat a message. They see only those messages; text you write while working is private. Answer quick questions directly. For a single quick lookup, just do it. For multiple lookups or longer work, make message_user your first tool call. Send one specific sentence about what you’ll check, then stop. Call no other tools until that message has been delivered. Then do the work and come back with the result.`;
}

export const ROUTINE_SILENT_REPLY_GUIDANCE = `If this routine's prompt, or the instructions it points to, says to stay silent when there is nothing to report, or makes reporting depend on a condition that does not hold, the entire final assistant reply must be exactly ${NO_RESPONSE} — no surrounding prose, no variants, no progress updates, no all-clear, and no meta note that you are staying silent. An instruction to leave the reply empty or write nothing means the same: reply ${NO_RESPONSE}. Do not call message_user unless you have something to report. Carry the owner’s latest answers into the requested work, including partial answers to earlier questions. Ask only for input or action still needed. If ask_user pauses a requested deliverable, include the completed portion in its detail. If that work exceeds the 4,000-character detail limit, do not call ask_user: send the full deliverable and the outstanding question together in your final reply.`;

export const REACTION_SILENT_REPLY_GUIDANCE = `The user reacted with an emoji to your message. Reply only if the reaction calls for it, such as a correction after 👎, a go-ahead on something you proposed, or a question. Otherwise the entire final assistant reply must be exactly ${NO_RESPONSE}, with no message_user call.`;

export const GROUP_UNADDRESSED_REPLY_GUIDANCE = `This message went to every member of the group and names nobody. Members decide at about the same time, so do not count on seeing the others' replies. Before using any tools, decide whether it is for you. Answer when it falls within your own description, or when it asks each member to reply. Stay silent when it fits another member's description better, or when no member's description fits it and you are not the first member listed. To stay silent, the entire final assistant reply must be exactly ${NO_RESPONSE}, with no tool calls, never a dot, a placeholder or an empty message.`;

/** Runs nobody is waiting on: routines, reactions, and deliveries from outside, such as webhooks. */
export function runAllowsSilentEmpty(trigger: string): boolean {
  return (
    trigger === "reaction" ||
    trigger === "routine" ||
    trigger === "webhook" ||
    isBackgroundRunTrigger(trigger)
  );
}

/**
 * Whether text written before a tool call may become a durable mid-turn chat bubble.
 * Routine, webhook and bot-to-bot runs hold it back, using the last segment as the final reply
 * only when the model supplies none and has not explicitly chosen silence.
 * Background runs never promote it.
 */
export function runPromotesMidTurnNarration(trigger: string): boolean {
  return (
    trigger !== "routine" &&
    trigger !== "webhook" &&
    trigger !== "bot_message" &&
    !isBackgroundRunTrigger(trigger)
  );
}

export const TICKET_SILENT_REPLY_GUIDANCE =
  "Ticket work is reported on the board, not in chat. Put updates and results in ticket_comment and keep the ticket status current with ticket_update. Use the existing ask or approval mechanism when user input is needed. Leave the final reply empty.";

/**
 * Messages mode only where a person waits on the reply and the bot can message them; every
 * other run keeps chat mode. A background helper cannot message anyone: its result goes back
 * to the bot.
 */
export function runReplyMode(
  trigger: string,
  botReplyMode: string,
  disabled?: ReadonlySet<string>,
): ReplyMode {
  return botReplyMode === "messages" &&
    isConversationalRun(trigger) &&
    trigger !== "bot_message" &&
    trigger !== BACKGROUND_HELPER_TRIGGER &&
    !runAllowsSilentEmpty(trigger) &&
    !disabled?.has("message_user")
    ? "messages"
    : "chat";
}

export function runReplyGuidance(trigger: string, replyMode: ReplyMode = "chat"): string {
  if (replyMode === "messages") return messagesModeReplyGuidance();
  if (trigger === "reaction") return REACTION_SILENT_REPLY_GUIDANCE;
  // The message that woke the bot says where its words go.
  if (trigger === "bot_message") return TEAMMATE_PROGRESS_GUIDANCE;
  if (isBackgroundRunTrigger(trigger)) return TICKET_SILENT_REPLY_GUIDANCE;
  return runAllowsSilentEmpty(trigger) ? ROUTINE_SILENT_REPLY_GUIDANCE : longWorkProgressGuidance();
}

export function replyGuidanceForOfferedTools(
  guidance: string,
  disabled?: ReadonlySet<string>,
): string | undefined {
  if (disabled?.has("save_page")) guidance = guidance.replace(LONG_AS_PAGE, LONG_AS_MESSAGES);
  if (!disabled?.has("message_user")) return guidance;
  if (guidance === longWorkProgressGuidance()) {
    return "Always put the complete final answer in your normal reply.";
  }
  if (guidance === REACTION_SILENT_REPLY_GUIDANCE) {
    return guidance.replace(", with no message_user call.", ".");
  }
  if (guidance === ROUTINE_SILENT_REPLY_GUIDANCE) {
    return guidance.replace(" Do not call message_user unless you have something to report.", "");
  }
  return guidance.includes("message_user") ? undefined : guidance;
}

export const DELEGATED_EMPTY_NOTICE =
  "The delegated bot completed its turn without a written summary.";

/** Failure used when a tool-bearing turn would otherwise complete as the empty notice. */
export const TOOL_STEPS_WITHOUT_RESPONSE =
  "The model finished its tool steps without a written response.";

/** The message's text blocks joined, untrimmed. */
export function messageBlocksText(blocks: readonly MessageBlock[]): string {
  return blocks
    .filter((block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text")
    .map((block) => block.text)
    .join("");
}

/** True when the only written completion is the empty delegated notice after tool steps. */
export function emptyDelegatedToolTurnShouldFail(blocks: MessageBlock[]): boolean {
  const text = messageBlocksText(blocks).trim();
  return text === DELEGATED_EMPTY_NOTICE && blocks.some((block) => block.kind === "steps");
}

export function completionMessageSegments(
  segments: MessageBlock[],
  options?: {
    allowSilentEmpty?: boolean;
    emptyResponseText?: string;
    suppressOutput?: boolean;
    skipEmptyFallback?: boolean;
  },
): MessageBlock[] {
  if (options?.suppressOutput) return [];
  const fallback = options?.emptyResponseText?.trim() || "done.";
  if (segments.length > 0) {
    if (
      !options?.allowSilentEmpty &&
      options?.emptyResponseText !== undefined &&
      !segments.some((segment) => segment.kind === "text" && segment.text)
    ) {
      return [...segments, { kind: "text", text: fallback }];
    }
    return segments;
  }
  if (options?.allowSilentEmpty || options?.skipEmptyFallback) return [];
  return [{ kind: "text", text: fallback }];
}

/**
 * How a message the person sends while the bot works reaches the model: it knows the message
 * came mid-task. The answer goes through message_user, because a plain-text answer ends the
 * turn and the task with it; without that tool it is only asked to take the message into account.
 */
export function midTaskMessagePrompt(text: string, canMessageUser: boolean): string {
  const next = canMessageUser
    ? "If it asks something or changes the plan, answer briefly with message_user, then continue the task."
    : "Take it into account and continue the task.";
  return `The person sent this while you were working:\n\n${text}\n\n${next}`;
}

const MID_TASK_SOURCES = {
  member: "another member of this chat",
  messaging: "a connected chat",
  webhook: "a webhook",
  routine: "your scheduled task",
} as const;

/** A message from anyone else arrives labelled with where it came from, with no call to reply. */
export function midTaskMessageFromPrompt(
  text: string,
  origin: keyof typeof MID_TASK_SOURCES | undefined,
): string {
  return `A message arrived from ${MID_TASK_SOURCES[origin ?? "member"]} while you were working:\n\n${text}`;
}
