import { useLingui } from "@lingui/react/macro";
import type { Bot, BotAvatarSet, LabFeature, Me, Space } from "@rakazo/contracts";
import { parseLabs, withLab } from "@rakazo/contracts";
import type { connectedAppMarks } from "@rakazo/core";
import { chatThreadKey } from "@rakazo/core";
import type { ComponentProps, RefObject } from "react";
import { Suspense } from "react";
import { lazyOverlay } from "../../components/ErrorBoundary";
import { setLabs } from "../../lib/bootstrap";
import { invalidateVoiceConsent } from "../../lib/calls/voice-consent";
import { appendComposerDraftText } from "../../lib/composer/composer-draft";
import type { SpaceQueries } from "../../lib/query/query";
import { queryClient } from "../../lib/query/query";
import type { createSpaceRpc, RpcClient } from "../../lib/query/rpc";
import { spaceSettingsScope, useOrganizations } from "../../lib/spaces/organizations";
import { FALLBACK_BOT_COLOR } from "./chat/chat-shared";
import type { ShellOverlay } from "./shell-overlay-url";

const LazyComputerOverlay = lazyOverlay(() =>
  import("./computers/computer-overlay").then((module) => module.ComputerOverlay),
);

export function ComputerOverlay(props: ComponentProps<typeof LazyComputerOverlay>) {
  return (
    <Suspense fallback={null}>
      <LazyComputerOverlay {...props} />
    </Suspense>
  );
}

const SettingsOverlay = lazyOverlay(() =>
  import("../settings/SettingsOverlay").then((module) => module.SettingsOverlay),
);
const PeerMessagesOverlay = lazyOverlay(() =>
  import("../settings/PeerMessagesOverlay").then((module) => module.PeerMessagesOverlay),
);
const PluginsOverlay = lazyOverlay(() =>
  import("../plugins/PluginsOverlay").then((module) => module.PluginsOverlay),
);
const SkillsDialog = lazyOverlay(() =>
  import("../../components/integrations/skills-dialog").then((module) => module.SkillsDialog),
);
const BotTemplatesDialog = lazyOverlay(() =>
  import("../../components/bot-templates/bot-templates-dialog").then(
    (module) => module.BotTemplatesDialog,
  ),
);
const AgentImportDialog = lazyOverlay(() =>
  import("./bots/agent-import-dialog").then((module) => module.AgentImportDialog),
);
const McpServersOverlay = lazyOverlay(() =>
  import("../integrations/McpServersOverlay").then((module) => module.McpServersOverlay),
);

/** The integrations, skills, bot templates, import and MCP overlays the URL opens. */
export function AppOverlays({
  overlay,
  setOverlay,
  activeBotId,
  activeBot,
  activeGroupId,
  activeThreadId,
  stdioEnabled,
  messagingEnabled,
  onConnectedAppsChange,
  onOpenBot,
}: {
  overlay: ShellOverlay;
  setOverlay: (next: ShellOverlay) => void;
  activeBotId: string | undefined;
  activeBot: Bot | undefined;
  activeGroupId: string | undefined;
  activeThreadId: string | undefined;
  stdioEnabled: boolean;
  /** Messaging settings can be opened; a link there is shown only then. */
  messagingEnabled: boolean;
  onConnectedAppsChange: (apps: ReturnType<typeof connectedAppMarks>) => void;
  onOpenBot: (bot: Bot) => void;
}) {
  const { t } = useLingui();
  const openTemplates = () => setOverlay({ kind: "templates" });
  const activeDraftKey = activeGroupId
    ? `group:${activeGroupId}`
    : activeBot
      ? chatThreadKey(`bot:${activeBot.id}`, activeThreadId ?? activeBot.threadId)
      : null;
  return (
    <>
      {overlay?.kind === "integrations" ? (
        <PluginsOverlay
          onConnectedAppsChange={onConnectedAppsChange}
          activeBotId={activeBotId}
          onClose={() => setOverlay(null)}
          onOpenMcp={() => setOverlay({ kind: "mcp" })}
          renderMcpForm={(catalog, onBack) => (
            <McpServersOverlay
              stdioEnabled={stdioEnabled}
              onClose={() => setOverlay(null)}
              startAdding={{ botId: activeBotId, catalog, onBack }}
            />
          )}
          onOpenMessaging={
            messagingEnabled
              ? () => setOverlay({ kind: "settings", section: "messaging", spaceId: null })
              : undefined
          }
        />
      ) : null}
      {overlay?.kind === "skills" ? (
        <SkillsDialog
          onClose={() => setOverlay(null)}
          onOpenTemplates={openTemplates}
          onCreateWithChat={
            activeDraftKey
              ? () => {
                  appendComposerDraftText(activeDraftKey, t`Help me create a new skill for `);
                  setOverlay(null);
                }
              : undefined
          }
        />
      ) : null}
      {overlay?.kind === "templates" ? (
        <BotTemplatesDialog
          onClose={() => setOverlay(null)}
          onOpenBot={(bot) => {
            setOverlay(null);
            onOpenBot(bot);
          }}
        />
      ) : null}
      {overlay?.kind === "import" ? (
        <AgentImportDialog
          onClose={() => setOverlay(null)}
          onCreated={(bot) => {
            setOverlay(null);
            onOpenBot(bot);
          }}
        />
      ) : null}
      {overlay?.kind === "mcp" ? (
        <McpServersOverlay
          editServerId={overlay.serverId}
          stdioEnabled={stdioEnabled}
          onClose={() => setOverlay(null)}
        />
      ) : null}
    </>
  );
}

/** Settings, opened from the URL, and a bot's conversation with another bot. */
export function SettingsOverlays({
  rpc,
  queries,
  overlay,
  setOverlay,
  settingsSpace,
  showSettings,
  spaces,
  renameSpace,
  removeSpace,
  leftSpace,
  pauseSpace,
  resumeSpace,
  refreshSpaces,
  alive,
  user,
  refetchSession,
  bootstrapMe,
  setBootstrapMe,
  messagingEnabled,
  peerConversation,
  setPeerConversation,
  active,
  peerBot,
  openNewSpace,
  onOpenBot,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: SpaceQueries;
  overlay: ShellOverlay;
  setOverlay: (next: ShellOverlay) => void;
  settingsSpace: Space | null;
  showSettings: boolean;
  spaces: Space[];
  renameSpace: (spaceId: string, name: string, client: RpcClient) => Promise<void>;
  removeSpace: (spaceId: string) => Promise<void>;
  leftSpace: (spaceId: string, activeSpaceId: string) => Promise<void>;
  /** Stops or restarts a Space this member owns, then updates the roster's entry for it. */
  pauseSpace: (spaceId: string, client: RpcClient) => Promise<void>;
  resumeSpace: (spaceId: string, client: RpcClient) => Promise<void>;
  refreshSpaces: () => Promise<void>;
  alive: RefObject<boolean>;
  user: { name?: string | null; email?: string } | undefined;
  refetchSession: () => Promise<unknown>;
  bootstrapMe: Me | null | undefined;
  setBootstrapMe: (update: (prev: Me | null | undefined) => Me | null | undefined) => void;
  messagingEnabled: boolean;
  peerConversation: { peerBotId: string; peerBotName: string } | null;
  setPeerConversation: (peer: null) => void;
  active: Bot | undefined;
  peerBot: (botId: string) => { color: string; avatarSet?: BotAvatarSet } | undefined;
  openNewSpace: (spaceId: string) => void;
  onOpenBot: (bot: Bot) => void;
}) {
  const { activeOrganizationId, organizations } = useOrganizations();
  const { spaces: settingsSpaces, creationSpaceId } = spaceSettingsScope(
    spaces,
    settingsSpace,
    activeOrganizationId,
    bootstrapMe?.spaceId,
    organizations,
  );
  const voiceStatusKey = queries.voice.status.queryKey();
  return (
    <>
      {overlay?.kind === "settings" && showSettings ? (
        <SettingsOverlay
          shellRpc={rpc}
          space={settingsSpace}
          spaces={settingsSpaces}
          onRenameSpace={renameSpace}
          onDeleteSpace={async (spaceId) => {
            await removeSpace(spaceId);
            if (alive.current) setOverlay(null);
          }}
          onPauseSpace={
            settingsSpace ? (client) => pauseSpace(settingsSpace.id, client) : undefined
          }
          onResumeSpace={
            settingsSpace ? (client) => resumeSpace(settingsSpace.id, client) : undefined
          }
          onLeftSpace={(spaceId, activeSpaceId) => {
            setOverlay(null);
            void leftSpace(spaceId, activeSpaceId);
          }}
          onOpenSpace={(spaceId) => setOverlay({ ...overlay, section: "space", spaceId })}
          onNewSpace={
            creationSpaceId
              ? () => {
                  setOverlay(null);
                  openNewSpace(creationSpaceId);
                }
              : undefined
          }
          name={user?.name ?? ""}
          onNameSaved={async () => {
            await refetchSession();
          }}
          email={user?.email}
          section={overlay.section}
          initialModelProvider={overlay.provider}
          onClearInitialModelProvider={() => setOverlay({ ...overlay, provider: null })}
          onSectionChange={(section) => setOverlay({ ...overlay, section, provider: null })}
          billingEnabled={bootstrapMe?.billingEnabled === true}
          showServerAdmin={Boolean(bootstrapMe?.serverAdminSetup)}
          sandboxProvider={bootstrapMe?.sandboxProvider}
          computerSettingsEnabled={bootstrapMe?.computerSettingsEnabled === true}
          onSandboxProviderChange={(sandboxProvider) =>
            setBootstrapMe((prev) => (prev ? { ...prev, sandboxProvider } : prev))
          }
          messagingEnabled={messagingEnabled}
          paymentWalletProvider={bootstrapMe?.paymentWalletProvider ?? null}
          timezone={bootstrapMe?.timezone ?? null}
          onTimezoneChange={async (timezone, client) => {
            const nextMe = await client.preferences.update({ timezone });
            setBootstrapMe((prev) => (prev ? { ...prev, timezone: nextMe.timezone } : nextMe));
          }}
          botAvatarSet={bootstrapMe?.botAvatarSet}
          onBotAvatarSetChange={async (botAvatarSet) => {
            const nextMe = await rpc.preferences.update({ botAvatarSet });
            setBootstrapMe((prev) =>
              prev ? { ...prev, botAvatarSet: nextMe.botAvatarSet } : nextMe,
            );
            // Unpinned bots were restyled with it. The save already succeeded, so a failed
            // refresh only waits for the roster's next re-read.
            void refreshSpaces().catch(() => undefined);
          }}
          labs={parseLabs(bootstrapMe?.labs)}
          labsAvailable={parseLabs(bootstrapMe?.labsAvailable)}
          onLabToggle={async (feature, enabled, client) => {
            const previous = parseLabs(bootstrapMe?.labs);
            const optimistic = withLab(previous, feature, enabled);
            const apply = (next: LabFeature[]) => {
              setLabs(next);
              setBootstrapMe((prev) => (prev ? { ...prev, labs: next } : prev));
            };
            apply(optimistic);
            try {
              apply((await client.preferences.update({ labToggle: { feature, enabled } })).labs);
            } catch (error) {
              apply(previous);
              throw error;
            }
          }}
          onAccountImported={refreshSpaces}
          onImportAgent={() => setOverlay({ kind: "import" })}
          onOpenBot={onOpenBot}
          onVoiceStatusMaybeChanged={async () => {
            invalidateVoiceConsent();
            try {
              queryClient.setQueryData(voiceStatusKey, await rpc.voice.status());
            } catch {
              // Prefer reopening Voice settings over starting a call with stale readiness.
              void queryClient.resetQueries({ queryKey: voiceStatusKey });
            }
          }}
          onClose={() => setOverlay(null)}
        />
      ) : null}
      {peerConversation && active ? (
        <PeerMessagesOverlay
          botId={active.id}
          botName={active.name}
          botColor={active.color}
          botAvatarSet={active.avatarSet}
          peerBotId={peerConversation.peerBotId}
          peerBotName={peerConversation.peerBotName}
          peerBotColor={peerBot(peerConversation.peerBotId)?.color ?? FALLBACK_BOT_COLOR}
          peerBotAvatarSet={peerBot(peerConversation.peerBotId)?.avatarSet}
          onClose={() => setPeerConversation(null)}
        />
      ) : null}
    </>
  );
}
