import type { MessagingInboundMessage } from "@rakazo/adapter-kit";

export function prefersTeamChatSurface(
  event: Pick<MessagingInboundMessage, "provider" | "workspaceId" | "isDirect">,
  teamChatBotId: string | undefined | null,
): boolean {
  if (!teamChatBotId) return false;
  // Every Slack DM gets its own team-chat thread, keyed by its DM channel, so each person's
  // DM stays apart from the others and from the bot's app chat. No linked identity is needed.
  if (event.provider === "slack") return true;
  return !event.isDirect && (event.provider === "teamchat-emulator" || Boolean(event.workspaceId));
}
