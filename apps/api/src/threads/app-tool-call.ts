import { randomUUID } from "node:crypto";
import type { McpConnector, startAppCardFollowUp } from "@rakazo/adapters";
import { McpAppToolRefusedError } from "@rakazo/adapters";
import type { ActionApprovalRule } from "@rakazo/core";
import {
  connectorKindFromToolName,
  deadlineSignal,
  resolveActionApprovalDetail,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";

/** A card's tool answers about as fast as the bot's own call to it would. */
const APP_TOOL_CALL_TIMEOUT_MS = 60_000;

type Viewer = { spaceId: string; userId: string };

type AppToolCallDeps = {
  prisma: Pick<PrismaClient, "message" | "run">;
  mcp?: Pick<McpConnector, "callAppTool">;
  /** The viewer's own approval rules. */
  rules: (viewer: Viewer) => Promise<ActionApprovalRule[]>;
  /** Starts the bot's follow-up of what the call did; unset where no turn can start. */
  followUp?: (input: Parameters<typeof startAppCardFollowUp>[1]) => Promise<unknown>;
};

/**
 * A tool call an app card made on its own server. Everything is read from the stored card, never
 * the view: the server is the one that showed that card, the bot is the message's, and the caller
 * must be the run's own user (the card shows their call with their connection). A tool that can
 * change things runs only after a click in the card, so only their Block rules apply: an Ask rule
 * would ask for the click they just made. A call that worked and was no read starts the bot's
 * follow-up in the card's chat.
 */
export async function callAppTool(
  deps: AppToolCallDeps,
  actor: Viewer,
  input: {
    threadId: string;
    messageId: string;
    artifactId: string;
    name: string;
    arguments: Record<string, unknown>;
    gesture: boolean;
  },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!deps.mcp) throw new McpAppToolRefusedError();
  const message = await deps.prisma.message.findFirst({
    where: { id: input.messageId, threadId: input.threadId, role: "bot", runId: { not: null } },
    select: { id: true, blocks: true, botId: true, runId: true },
  });
  const card = message
    ? storedMessageBlocks(message).find(
        (block) => block.kind === "app" && block.artifactId === input.artifactId,
      )
    : undefined;
  if (!message?.botId || card?.kind !== "app" || !card.serverId) throw new McpAppToolRefusedError();
  const run = await deps.prisma.run.findFirst({
    where: { id: message.runId ?? "", spaceId: actor.spaceId },
    select: { userId: true },
  });
  if (run?.userId !== actor.userId) throw new McpAppToolRefusedError();
  const actionId = randomUUID();
  const operationId = `app-tool:${input.messageId}:${actionId}`;
  const context = {
    operationId,
    traceId: operationId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: message.botId,
    signal: deadlineSignal(APP_TOOL_CALL_TIMEOUT_MS, signal),
  };
  getLogger().info("mcp_app.tool_call", {
    "tool.name": input.name,
    "connector.id": card.serverId,
    "space.id": actor.spaceId,
    gesture: input.gesture,
  });
  let toolReadOnly: boolean | undefined;
  const result = await deps.mcp.callAppTool(
    {
      serverId: card.serverId,
      toolName: input.name,
      args: input.arguments,
      gesture: input.gesture,
    },
    context,
    async (toolName, readOnly) => {
      toolReadOnly = readOnly;
      const rules = await deps.rules(actor);
      const connectorKind = connectorKindFromToolName(toolName);
      return (
        resolveActionApprovalDetail({ toolName, connectorKind, readOnly, rules }).decision ===
        "deny"
      );
    },
  );
  // The card has its answer either way; a follow-up that fails to start must not undo it.
  await bestEffort(
    "start app card follow-up",
    deps.followUp?.({
      ...actor,
      threadId: input.threadId,
      messageId: input.messageId,
      artifactId: input.artifactId,
      actionId,
      tool: input.name,
      readOnly: toolReadOnly,
      result,
    }),
  );
  return result;
}
