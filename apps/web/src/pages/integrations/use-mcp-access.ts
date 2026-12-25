import { useLingui } from "@lingui/react/macro";
import type { McpServer } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { AgentAccess } from "../../components/integrations/agent-access";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorDetails } from "../../lib/query/user-error";

export function useMcpAccess() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const serversOptions = queries.mcp.servers.list.queryOptions();
  const botsOptions = queries.bots.list.queryOptions();
  const botsQuery = useQuery(botsOptions);
  const assignmentsOptions = queries.mcp.assignments.all.queryOptions();
  const assignmentsQuery = useQuery(assignmentsOptions);
  const bots = useMemo(
    () => (botsQuery.data ?? []).filter((bot) => !bot.archivedAt),
    [botsQuery.data],
  );
  const assignmentsReady =
    botsQuery.isSuccess &&
    !botsQuery.isFetching &&
    assignmentsQuery.isSuccess &&
    !assignmentsQuery.isFetching;
  const loadFailed = botsQuery.isError || assignmentsQuery.isError;
  // A change sends the whole list of bots, so the next one waits until this one is shown.
  const agentsSave = useSave({
    save: async (input: AgentAccess & { id: string }, client) => {
      const updated = await client.mcp.servers.agents(input);
      await Promise.all([
        writeSaved(queryClient, serversOptions.queryKey, (current) =>
          (current ?? []).map((item) => (item.id === input.id ? updated.server : item)),
        ),
        writeSaved(queryClient, assignmentsOptions.queryKey, (all) => [
          ...(all ?? []).filter((entry) => entry.serverId !== input.id),
          ...updated.assignments,
        ]),
      ]);
    },
  });
  const accessError = agentsSave.error
    ? errorDetails(agentsSave.error, t`Could not update bot access`)
    : null;
  function setServerAgents(server: McpServer, access: AgentAccess) {
    if (!assignmentsReady) return;
    agentsSave.reset();
    agentsSave.run({ id: server.id, ...access });
  }

  function accessOf(server: McpServer): AgentAccess {
    const assigned = new Set(
      (assignmentsQuery.data ?? [])
        .filter((row) => row.serverId === server.id)
        .map((row) => row.botId),
    );
    return {
      allBots: server.allBots ?? false,
      botIds: bots.filter((bot) => assigned.has(bot.id)).map((bot) => bot.id),
    };
  }

  return {
    botsOptions,
    assignmentsOptions,
    bots,
    assignmentsLoaded: assignmentsQuery.data !== undefined,
    assignmentsReady,
    agentsSave,
    accessError,
    accessOf,
    setServerAgents,
    loadFailed,
  };
}
