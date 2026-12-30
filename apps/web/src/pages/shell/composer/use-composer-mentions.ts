import { useLingui } from "@lingui/react/macro";
import type { Bot, Connection, ConnectionCatalogItem, Group, Routine } from "@rakazo/contracts";
import {
  buildComposerMentionOptions,
  canMentionTeammates,
  composerMentionGroup,
  connectedAppMarks,
  createRoutineMentionBatcher,
  mentionConnectorsFrom,
} from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SpaceQueries } from "../../../lib/query/query";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";

function routineListData(results: Array<{ data?: Routine[] }>) {
  return results.map((result) => result.data);
}

function connectedAppMarksOf(
  data: { catalog: ConnectionCatalogItem[] | null; connections: Connection[] | null } | undefined,
) {
  return data?.catalog && data.connections ? connectedAppMarks(data.catalog, data.connections) : [];
}

/** What the composer can @mention, and the connected apps the sidebar footer shows. */
export function useComposerMentions({
  spaceId,
  userId,
  rpc,
  queries,
  bots,
  activeBot,
  groups,
  groupId,
  integrationsOpen,
  initialBotsLoaded,
  mentionsActive = true,
}: {
  spaceId: string | null;
  userId: string | undefined;
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: SpaceQueries;
  bots: Bot[];
  activeBot?: Bot;
  groups: Group[];
  groupId: string | undefined;
  integrationsOpen: boolean;
  initialBotsLoaded: boolean;
  /** Defer routine and teammate mention queries until the composer needs them. */
  mentionsActive?: boolean;
}) {
  const { i18n } = useLingui();
  const [mentionsOpened, setMentionsOpened] = useState(false);
  const onMentionOpen = useCallback(() => setMentionsOpened(true), []);
  const mentionsEnabled = mentionsActive || mentionsOpened;
  const loadRoutineMentions = useMemo(
    () =>
      createRoutineMentionBatcher(
        (botIds, signal) => rpc.routines.listForMentions({ botIds }, { signal }),
        (botId, signal) => rpc.routines.list({ botId }, { signal }),
      ),
    [rpc],
  );
  const routineLists = useQueries({
    queries: bots.map((bot) => ({
      ...queries.routines.list.queryOptions({ input: { botId: bot.id } }),
      queryFn: ({ signal }: { signal: AbortSignal }) => loadRoutineMentions(bot.id, signal),
      enabled: mentionsEnabled,
    })),
    combine: routineListData,
  });
  const mentionRoutines = useMemo(
    () =>
      bots.flatMap((bot, index) =>
        (routineLists[index] ?? []).map((routine) => ({ ...routine, botName: bot.name })),
      ),
    [bots, routineLists],
  );
  const composerConnections = useQuery({
    queryKey: [...queries.connections.catalog.queryKey({ input: {} }), "with-connections"],
    // The catalog call reconciles connection rows, so list them after it.
    queryFn: async () => {
      const catalog = await rpc.connections.catalog({}).catch(() => null);
      const connections = await rpc.connections.list().catch(() => null);
      return { catalog, connections };
    },
    enabled: initialBotsLoaded,
  });
  // Apps can change in the integrations overlay; leaving it refreshes what the composer offers.
  const wasIntegrationsOpen = useRef(integrationsOpen);
  useEffect(() => {
    if (wasIntegrationsOpen.current && !integrationsOpen) {
      void queryClient.invalidateQueries({ queryKey: queries.connections.key() });
    }
    wasIntegrationsOpen.current = integrationsOpen;
  }, [integrationsOpen, queries]);
  // A changed roster refreshes connection data too.
  const mentionBotsKey = useMemo(
    () => bots.map((bot) => `${bot.id}:${bot.name}`).join(","),
    [bots],
  );
  const connectionsRoster = useRef<string | null>(null);
  useEffect(() => {
    if (!initialBotsLoaded) return;
    const previous = connectionsRoster.current;
    connectionsRoster.current = mentionBotsKey;
    if (previous !== null && previous !== mentionBotsKey) void composerConnections.refetch();
  }, [initialBotsLoaded, mentionBotsKey]);
  const [footerLogos, setFooterLogos] = useState(() =>
    connectedAppMarksOf(composerConnections.data),
  );
  useEffect(() => {
    if (composerConnections.data?.catalog && composerConnections.data.connections) {
      setFooterLogos(connectedAppMarksOf(composerConnections.data));
    }
  }, [composerConnections.data]);
  const mentionConnectors = useMemo(() => {
    const { catalog, connections } = composerConnections.data ?? {};
    return bots.length === 0 ? [] : mentionConnectorsFrom(connections ?? [], catalog ?? []);
  }, [bots.length, composerConnections.data]);
  const inGroup = Boolean(groupId);
  const showPeople = inGroup || canMentionTeammates(activeBot);
  const roster = useQuery({
    ...queries.spaces.members.list.queryOptions({ input: { spaceId: spaceId ?? "" } }),
    enabled: mentionsEnabled && showPeople && Boolean(spaceId),
  }).data?.members;
  const people = showPeople && spaceId ? roster : undefined;
  const groupMembers = groups.find((group) => group.id === groupId)?.members;
  const composerMentionTargets = useMemo(
    () =>
      buildComposerMentionOptions({
        query: "",
        ...composerMentionGroup(groupId, groupMembers),
        people,
        myUserId: userId,
        bots,
        groups,
        routines: mentionRoutines,
        connectors: mentionConnectors,
        cronLabels: cronLabels(i18n.locale),
      }),
    [
      bots,
      people,
      userId,
      groupId,
      groupMembers,
      groups,
      i18n.locale,
      mentionConnectors,
      mentionRoutines,
    ],
  );
  return { composerMentionTargets, footerLogos, setFooterLogos, onMentionOpen };
}
