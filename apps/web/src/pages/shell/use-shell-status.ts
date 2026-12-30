import type { AgentSkillCatalogEntry, VoiceStatus } from "@rakazo/contracts";
import type { BotChatConnection } from "@rakazo/core/messaging-providers";
import { chatConnections as chatConnectionsFrom } from "@rakazo/core/messaging-providers";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import type { SpaceQueries } from "../../lib/query/query";
import { queryClient } from "../../lib/query/query";

const NO_AGENT_SKILLS: AgentSkillCatalogEntry[] = [];
const NO_PROVIDERS: string[] = [];

export interface ShellStatusOptions {
  /** Load the space's slash-command skill catalog immediately; false defers until refreshAgentSkills(). */
  loadSkills?: boolean;
  /** Load messaging status and installations immediately; false defers until enabled. */
  loadMessaging?: boolean;
}

/** What the space has set up that the shell offers around the chat: skills, messaging and voice. */
export function useShellStatus(
  queries: SpaceQueries,
  signedIn: boolean,
  options?: ShellStatusOptions,
) {
  const [skillsRequested, setSkillsRequested] = useState(false);
  const skillsEnabled = (options?.loadSkills ?? true) || skillsRequested;
  const loadMessaging = options?.loadMessaging ?? true;
  const agentSkills =
    useQuery({
      ...queries.agentSkills.list.queryOptions(),
      enabled: skillsEnabled,
    }).data ?? NO_AGENT_SKILLS;
  const refreshAgentSkills = useCallback(() => {
    setSkillsRequested(true);
    void queryClient.invalidateQueries({ queryKey: queries.agentSkills.list.queryKey() });
  }, [queries]);
  const messagingStatus = useQuery({
    ...queries.messaging.status.queryOptions(),
    enabled: signedIn && loadMessaging,
  }).data;
  // Workspaces answer as one of the person's bots too, so their messages can start its routines.
  const installations = useQuery({
    ...queries.messaging.installations.list.queryOptions(),
    enabled: signedIn && loadMessaging && Boolean(messagingStatus?.enabled),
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
