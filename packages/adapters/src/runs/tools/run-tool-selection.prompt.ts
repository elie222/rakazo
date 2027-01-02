import { supportedDevSandboxProviders } from "../../computers/sandbox/sandbox-kind-capabilities.js";

/** Model-facing reasons for a built-in tool this run was not offered, by why it was dropped. */
export function groupMessageBotUnavailableReason(messageGroupOffered: boolean): string {
  return messageGroupOffered
    ? "message_bot is not available in group threads. Use message_group with the member's bot_id instead."
    : "message_bot is not available in group threads.";
}

export function createdRunToolUnavailableReason(name: string): string {
  return `${name} is not available until the user says what this bot is for. Use ask_user.`;
}

export function backgroundRunToolUnavailableReason(
  name: string,
  ticketCommentOffered: boolean,
): string {
  return ticketCommentOffered
    ? `${name} is not available in a background run. Report through ticket_comment instead.`
    : `${name} is not available in a background run.`;
}

export function disabledBuiltinToolUnavailableReason(name: string): string {
  return `${name} is turned off for this bot.`;
}

export function computerUnavailableToolReason(name: string): string {
  return `${name} is not available because no computer is configured for this bot.`;
}

export function computerModeToolUnavailableReason(name: string): string {
  return `${name} is only available in computer mode. Call enter_computer_mode first.`;
}

export function devSandboxUnavailableReason(provider: string): string {
  return `This ${provider} computer works without a dev sandbox connection. The operator can configure a supported sandbox provider (${supportedDevSandboxProviders.join(", ")}).`;
}
