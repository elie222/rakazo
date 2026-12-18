import {
  BACKGROUND_HELPER_TRIGGER,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
} from "@rakazo/core";
import { mayBeChannelMessage, mayCreateBots } from "@rakazo/db";
import { createApprovedEffectReplayQueue } from "../../approvals/approval-effect.js";
import { appendOutsideText, taskPromptIsOutside } from "../../approvals/review-target-sources.js";
import type { RunMediaSources } from "../../media/media-sources.js";
import { teamChatRunCapabilities } from "../../messaging/team-chat/team-chat-tools.js";
import { macAppsAvailable } from "../../personal-calendar/native-calendar.js";
import { phoneCallToolAccess } from "../../phone-calls/phone-call-tool-access.js";
import {
  ROUTINE_APP_DATA_NOTE,
  ROUTINE_MCP_EVENT_NOTE_START,
  ROUTINE_RESTOCK_NOTE_START,
} from "../../routines/routine-watch.prompt.js";
import { filterStrategicInitiativeTools } from "../../routines/strategic-initiative.js";
import { backgroundHelpersAllowed } from "../../tasks/background-helpers.js";
import { TASK_CATALOG_GUIDANCE } from "../../tasks/task-catalog.prompt.js";
import { agentConnectionTools } from "../../tools/builtin.tool-definition.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { APPROVED_EFFECT_REPLAY_ORDER } from "../lifecycle/run-effects.js";
import {
  devSandboxAvailability,
  dispatchToolName,
  offersAgentConnectionTools,
  selectBuiltinToolsForRun,
  selectDevTaskBuiltinTools,
  unavailableBuiltinToolReasons,
} from "../tools/run-tool-selection.js";
import { historyMyChatsAllowed } from "../tools/run-tools-memory.js";
import { historyReplaysOutsideContent, historyToolResults } from "../turn/tool-step-calls.js";
import type { RunCapabilities } from "./run-assembly-capabilities.js";
import type { TurnContext } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords, SavedTurn } from "./run-assembly-records.js";
import { BOT_DIRECTORY_LIMIT } from "./run-instructions.prompt.js";
import { createRunTrustLoaders } from "./run-trust.js";

export async function selectRunTools(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    turnContext: TurnContext;
    capabilities: RunCapabilities;
    meetingTranscriptsAvailable?: boolean;
    media: RunMediaSources;
  },
) {
  const { contextStrategy, paidServices, credentialProxy } = services;
  const { deps, run, runId } = hold;
  const { checkpointLoadError, turnCheckpoint } = parts.saved;
  const {
    bot,
    channelId,
    conversationRun,
    conversationThread,
    nonOwnerChatRun,
    sourceBlocks,
    task,
    ticketBoardEnabled,
    calendarEnabled,
    collectionsEnabled,
    unknownChannelSourceId,
    ownerComputerRoutine,
    privateMemberUserId,
  } = parts.records;
  const { connectedPlugins, semanticMemory } = parts.connected;
  const { discovered, groupReplyOptional, history, semanticMemoryEnabled } = parts.turnContext;
  const {
    cloudAgentEnabled,
    cloudAgentCleanupEnabled,
    computerAvailable,
    computerScreenshotAllowed,
    disabledBuiltinTools,
    emailInbox,
    emailName,
    graphicalToolsAllowed,
    hasMessagingIdentity,
    ownerStartedRun,
    pageBrowserAllowed,
    paymentWalletEnabled,
    phoneAppUsage,
    sourceMessage,
    userComputerScreen,
    userComputerShell,
    voiceCall,
  } = parts.capabilities;
  const isDevTaskRun = Boolean(parts.records.devTask);
  const myChatsAllowed = isDevTaskRun
    ? false
    : historyMyChatsAllowed(
        conversationRun,
        parts.records.origin?.sourceMessage ?? sourceMessage,
        nonOwnerChatRun ||
          Boolean(
            channelId ||
              conversationThread.externalConversationId ||
              (sourceMessage && mayBeChannelMessage(sourceMessage)),
          ),
      );
  // Groups use their own roster. Owner-computer routines and dev tasks cannot read or message other bots.
  const teammates =
    conversationThread.groupId || ownerComputerRoutine || isDevTaskRun
      ? []
      : await deps.prisma.bot.findMany({
          where: {
            spaceId: run.spaceId,
            archivedAt: null,
            id: { not: bot.id },
            thread: { isNot: null },
          },
          select: { id: true, name: true, description: true },
          orderBy: { createdAt: "asc" },
          take: BOT_DIRECTORY_LIMIT,
        });
  // Another group the bot belongs to, which post_to_group can post into.
  const otherGroups = isDevTaskRun
    ? []
    : await deps.prisma.chatGroup.findMany({
        where: {
          spaceId: run.spaceId,
          archivedAt: null,
          thread: { isNot: null },
          members: { some: { botId: bot.id } },
          ...(conversationThread.groupId ? { id: { not: conversationThread.groupId } } : {}),
        },
        select: { id: true },
        take: 1,
      });
  const sandbox =
    !isDevTaskRun && computerAvailable
      ? await devSandboxAvailability(deps.sandbox, run.userId, parts.capabilities.computerKind)
      : undefined;
  const builtins = isDevTaskRun
    ? selectDevTaskBuiltinTools({
        trigger: run.trigger,
        historyRetrievalEnabled: contextStrategy !== "current" && !unknownChannelSourceId,
        disabledBuiltinTools: bot.disabledBuiltinTools,
      })
    : [
        ...selectBuiltinToolsForRun({
          ticketBoardEnabled,
          macApps: await macAppsAvailable(
            deps.prisma,
            run,
            sourceMessage?.nativeCalendarDeviceDigest,
          ),
          calendarEnabled,
          collectionsEnabled,
          ...(await phoneCallToolAccess(deps, run, parts)),
          historyRetrievalEnabled: contextStrategy !== "current" && !unknownChannelSourceId,
          historyMyChats: myChatsAllowed,
          ownPromptOnly: ownerComputerRoutine,
          routineItemsEnabled: Boolean(parts.records.routineItems),
          meetingTranscriptsAvailable: parts.meetingTranscriptsAvailable,
          teamChatCapabilities: await teamChatRunCapabilities(deps, run, conversationThread),
          memoryArchiveAvailable: parts.turnContext.memoryArchiveAvailable,
          computerAvailable,
          devSandboxesAvailable: sandbox?.available,
          graphicalToolsAllowed,
          computerScreenshotAllowed:
            computerScreenshotAllowed &&
            Boolean(deps.artifacts) &&
            !nonOwnerChatRun &&
            !channelId &&
            !conversationThread.externalConversationId,
          pageBrowserAllowed,
          groupId: conversationThread.groupId,
          trigger: run.trigger,
          semanticMemoryEnabled,
          semanticMemoryForgets: Boolean(semanticMemory?.forget),
          semanticMemoryReflects: Boolean(semanticMemory?.reflect),
          mediaImagesEnabled: Boolean(deps.artifacts && parts.media.image),
          mediaVideoEnabled: Boolean(deps.artifacts && parts.media.video),
          paidServicesEnabled: Boolean(paidServices),
          credentialProxy: credentialProxy?.displayName,
          cloudAgentEnabled,
          cloudAgentCleanupEnabled,
          paymentWalletEnabled,
          messagingChannelRun: nonOwnerChatRun,
          voiceCall,
          // Every member already got a message that names nobody, so a handoff only repeats it.
          disabledBuiltinTools: groupReplyOptional
            ? [...(bot.disabledBuiltinTools ?? []), "handoff_to_bot"]
            : bot.disabledBuiltinTools,
          fleetManagement: bot.fleetManagement,
          createBotsAllowed: await mayCreateBots(deps.prisma, run),
          hasTeammates: teammates.length > 0,
          onlyRequester:
            teammates.length === 1 && teammates[0]?.id === parts.records.peerMessage?.fromBotId,
          peerIntent: parts.records.peerMessage?.intent,
          hasGroups: otherGroups.length > 0,
          privateChat: Boolean(privateMemberUserId),
          followUpFromUser: sourceMessage?.role === "user",
          userComputer: userComputerShell,
          userComputerScreen,
          phoneAppUsage,
          emailInbox,
          emailClaimable:
            Boolean(deps.inboundEmailDomain) && !emailName && run.userId === bot.userId,
          emailSend: Boolean(deps.email),
        }).filter(
          (tool) =>
            tool.name !== "run_subagent" || backgroundHelpersAllowed({ trigger: run.trigger }),
        ),
        // Cross-owner agent connections only exist for chat-linked bots. The chat link is its
        // creator's, and a connected agent's messages run as them, so only their runs may
        // open, approve or use one.
        ...(run.userId === bot.userId &&
        !ownerComputerRoutine &&
        !privateMemberUserId &&
        offersAgentConnectionTools({
          hasMessagingIdentity,
          crossSpaceCommunication: bot.crossSpaceCommunication === true,
          trigger: run.trigger,
        })
          ? agentConnectionTools.filter((tool) => !disabledBuiltinTools.has(tool.name))
          : []),
      ];
  const strategicBuiltins = filterStrategicInitiativeTools(builtins, {
    trigger: run.trigger,
    clientNonce: run.clientNonce,
  });
  // Connector and MCP results are other services' text, which a routine with its owner's computer
  // or an isolated development task never reads.
  const exposedConnectorTools =
    ownerComputerRoutine || isDevTaskRun
      ? []
      : discovered.flatMap((tool) => {
          const name = dispatchToolName(tool);
          return name ? [{ ...tool, name }] : [];
        });
  const strategicConnectorTools = filterStrategicInitiativeTools(exposedConnectorTools, {
    trigger: run.trigger,
    clientNonce: run.clientNonce,
  });
  const connectorTools = new Map(strategicConnectorTools.map((tool) => [tool.name, tool] as const));
  const trustLoaders = createRunTrustLoaders(deps, {
    run,
    runId,
    botId: bot.id,
    taskPrompt: task.prompt,
    ownerStartedRun,
    messagingChannelRun: nonOwnerChatRun,
    sourceMessage,
    ownerChatMessageBlocks: nonOwnerChatRun ? undefined : sourceBlocks,
    connectedPlugins,
  });
  // Outbound destinations this run may reach without asking. See outboundSiteGate and
  // connectorReadRequiresApproval; approvals from earlier attempts are read back from effects.
  const searchResultUrls = new Set<string>();
  // The task keeps the event, restock or app note from when the run fired, even if the routine
  // changes later. Each carries text from outside: an event's payload, a product page's fields,
  // what an app returned.
  const hasWatchedOutsideInput =
    run.trigger === "routine" &&
    (task.prompt.includes(ROUTINE_MCP_EVENT_NOTE_START) ||
      task.prompt.includes(ROUTINE_RESTOCK_NOTE_START) ||
      task.prompt.includes(ROUTINE_APP_DATA_NOTE));
  const recordedHistory = history.flatMap((entry) =>
    entry.role === "user" && containsMeetingTranscript(entry.content) ? [entry.content] : [],
  );
  const initiallyTainted =
    recordedHistory.length > 0 ||
    containsMeetingTranscript(task.prompt) ||
    run.trigger === BACKGROUND_HELPER_TRIGGER ||
    run.trigger === HELPER_RESULT_TRIGGER ||
    !ownerStartedRun ||
    hasWatchedOutsideInput ||
    Boolean(turnCheckpoint) ||
    Boolean(checkpointLoadError) ||
    historyReplaysOutsideContent(history);
  // What Auto Review checks a call's targets against: a run someone else started carries their
  // words in its task, and replayed history the results earlier turns read.
  const initialOutsideText = [
    ...recordedHistory,
    ...(taskPromptIsOutside(run, ownerStartedRun, task.prompt)
      ? [parts.turnContext.routinePrompt ?? task.prompt]
      : []),
    ...historyToolResults(history),
  ].reduce<string>(appendOutsideText, "");
  // The creation intro only asks what the bot is for (see selectBuiltinToolsForRun),
  // so it gets no connector tools either.
  const tools =
    run.trigger === "created"
      ? strategicBuiltins
      : [...strategicBuiltins, ...strategicConnectorTools];
  // Reasons come from the bot's own settings, not the handoff_to_bot entry added above.
  const unavailableToolReasons = unavailableBuiltinToolReasons(
    {
      groupId: conversationThread.groupId,
      trigger: run.trigger,
      disabledBuiltinTools: bot.disabledBuiltinTools,
      computerAvailable,
      sandboxProviderWithoutConnection:
        ownerStartedRun && !nonOwnerChatRun ? sandbox?.missingProvider : undefined,
    },
    tools,
  );
  const taskCatalogInstruction = tools.some((tool) => tool.name === "task_catalog")
    ? TASK_CATALOG_GUIDANCE
    : undefined;
  const approvedEffects = await deps.prisma.externalEffect.findMany({
    where: { runId, status: "approved" },
    orderBy: APPROVED_EFFECT_REPLAY_ORDER,
    select: { kind: true, request: true, idempotencyKey: true },
  });
  const approvedEffectReplays = createApprovedEffectReplayQueue(approvedEffects);
  return {
    teammates,
    myChatsAllowed,
    strategicBuiltins,
    connectorTools,
    trustLoaders,
    searchResultUrls,
    initiallyTainted,
    initialOutsideText,
    tools,
    unavailableToolReasons,
    taskCatalogInstruction,
    approvedEffects,
    approvedEffectReplays,
  };
}

export type SelectedRunTools = Awaited<ReturnType<typeof selectRunTools>>;
