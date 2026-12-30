import type { Bot, McpServer } from "@rakazo/contracts";
import { assistantChatTools, assistantConnectionMode } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../query/query";

type AssistantChatBinding = { id: string; revision: number };
export type AssistantChatTarget = { botId: string; binding: AssistantChatBinding };
type AssistantAssignment = {
  botId: string;
  serverId: string;
  allowAllTools: boolean;
  allowedTools: string[];
};

export function assistantChatBinding(bot: Bot | undefined): AssistantChatBinding | undefined {
  const id = bot?.externalChatId;
  const revision = bot?.externalChatRevision;
  return id && revision ? { id, revision } : undefined;
}

export function assistantChatSendIssue(
  bot: Bot | undefined,
  expected: AssistantChatTarget | undefined,
  hasExtras: boolean,
): "changed" | "extras" | undefined {
  if (!expected && !bot?.externalChatId) return undefined;
  const binding = assistantChatBinding(bot);
  if (
    !expected ||
    !binding ||
    expected.botId !== bot?.id ||
    expected.binding.id !== binding.id ||
    expected.binding.revision !== binding.revision
  ) {
    return "changed";
  }
  return hasExtras ? "extras" : undefined;
}

export function assistantChatConnections(
  botId: string,
  servers: readonly McpServer[],
  assignments: readonly AssistantAssignment[],
): McpServer[] {
  const soleAssignments = new Map<string, AssistantAssignment | null>();
  for (const assignment of assignments) {
    const { serverId } = assignment;
    soleAssignments.set(serverId, soleAssignments.has(serverId) ? null : assignment);
  }
  return servers.filter((server) => {
    const assignment = soleAssignments.get(server.id);
    return (
      assistantConnectionMode(server) === "direct" &&
      server.enabled &&
      server.organization === false &&
      server.allBots === false &&
      server.availability?.allSpaces === false &&
      server.availability.spaceIds.length === 1 &&
      !server.installId &&
      assignment?.botId === botId &&
      (assignment.allowAllTools || assignment.allowedTools.includes(assistantChatTools.direct))
    );
  });
}

export function useAssistantChatConnections(bot: Bot | undefined, enabled: boolean) {
  const queries = useSpaceQueries(bot?.spaceId);
  const options = { enabled, refetchOnMount: "always" } as const;
  const servers = useQuery({ ...queries.mcp.servers.list.queryOptions(), ...options });
  const assignments = useQuery({ ...queries.mcp.assignments.all.queryOptions(), ...options });
  const checking = enabled && (servers.isPending || assignments.isPending);
  const choices =
    enabled && bot && servers.isSuccess && assignments.isSuccess
      ? assistantChatConnections(bot.id, servers.data, assignments.data)
      : [];
  const binding = assistantChatBinding(bot);
  const connected = choices.find(
    (server) => server.id === binding?.id && server.revision === binding.revision,
  );
  return { choices, connected, checking };
}
