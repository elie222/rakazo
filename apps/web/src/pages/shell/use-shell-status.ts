import type { AgentSkillCatalogEntry, VoiceStatus } from "@rakazo/contracts";
import type { BotChatConnection } from "@rakazo/core/messaging-providers";
import { chatConnections as chatConnectionsFrom } from "@rakazo/core/messaging-providers";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { SpaceQueries } from "../../lib/query/query";
import { queryClient } from "../../lib/query/query";

const NO_AGENT_SKILLS: AgentSkillCatalogEntry[] = [];
const NO_PROVIDERS: string[] = [];

/** What the space has set up that the shell offers around the chat: skills, messaging and voice. */
export function useShellStatus(queries: SpaceQueries, signedIn: boolean) {
  const agentSkills = useQuery(queries.agentSkills.list.queryOptions()).data ?? NO_AGENT_SKILLS;
  const refreshAgentSkills = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queries.agentSkills.list.queryKey() });
  }, [queries]);
  const messagingStatus = useQuery({
    ...queries.messaging.status.queryOptions(),
    enabled: signedIn,
  }).data;
  // Workspaces answer as one of the person's bots too, so their messages can start its routines.
  const installations = useQuery({
    ...queries.messaging.installations.list.queryOptions(),
    enabled: signedIn && Boolean(messagingStatus?.enabled),
  }).data?.installations;
  const chatConnections = useMemo<BotChatConnection[]>(
    () => chatConnectionsFrom(messagingStatus, installations),
    [messagingStatus, installations],
  );
  const voice = useQuery(queries.voice.status.queryOptions());
  /** Undefined while it loads, null when it could not. */
  const voiceStatus: VoiceStatus | null | undefined =
    voice.data ?? (voice.isPending ? undefined : null);
  return {
    agentSkills,
    refreshAgentSkills,
    messagingEnabled: messagingStatus?.enabled ?? false,
    messagingProviders: messagingStatus?.providers ?? NO_PROVIDERS,
    messagingIdentities: messagingStatus?.identities,
    chatConnections,
    voiceStatus,
  };
}
