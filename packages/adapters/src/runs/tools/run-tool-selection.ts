import type { ConnectorRoute, ConnectorTool, DevSandboxProviderMethods } from "@rakazo/adapter-kit";
import type { BotMessageIntent } from "@rakazo/contracts";
import {
  disabledBuiltinToolSet,
  FLEET_TOOL_NAMES,
  FLEET_WRITE_TOOL_NAMES,
} from "@rakazo/contracts";
import {
  approvalCardExpires,
  BACKGROUND_HELPER_TRIGGER,
  HELPER_RESULT_TRIGGER,
  isBackgroundRunTrigger,
  isConversationalRun,
  isOwnerStartedRun,
  PERSON_RUN_TRIGGERS,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { READ_USAGE } from "../../billing/read-usage.tool-definition.js";
import { selectCloudAgentTools } from "../../cloud-agents/cloud-agent-tools-select.js";
import { isKnownSandboxKind } from "../../computers/computer-providers.js";
import { DEV_SANDBOX_TOOL } from "../../computers/dev-sandboxes/dev-sandbox.tool-definition.js";
import {
  CONNECT_CREDENTIAL_PROXY,
  connectCredentialProxyTool,
} from "../../credential-proxy/credential-proxy.tool-definition.js";
import {
  DEV_WORKSPACE_ALL_TOOL_NAMES,
  DEV_WORKSPACE_READ_ONLY_TOOL_NAMES,
  devWorkspaceReadOnlyTools,
  devWorkspaceWriteTools,
} from "../../dev-workspace/dev-workspace.tool-definition.js";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { selectMemoryTools } from "../../memory/memory-tools.js";
import {
  BROADCAST_TEAM_CHAT_REPLY,
  DELETE_TEAM_CHAT_MESSAGE,
  GET_TEAM_CHAT_MESSAGE_LINK,
} from "../../messaging/team-chat/team-chat-tools.tool-definition.js";
import { filterImageReturningComputerTools } from "../../models/model-vision.js";
import { ROUTINE_ITEMS_TOOL } from "../../routines/items/routine-items.tool-definition.js";
import {
  agentConnectionTools,
  builtinAgentTools,
  macAppTools,
} from "../../tools/builtin.tool-definition.js";
import {
  attachFileWithScreenshot,
  shellDescription,
} from "../../tools/builtin-computer.tool-definition.js";
import { searchHistoryThisChat } from "../../tools/builtin-memory.tool-definition.js";
import { scheduleCreateWithTeammates } from "../../tools/builtin-work.tool-definition.js";
import { uniquifyInstalledToolName } from "../../tools/lazy-tool-catalog.js";
import {
  filterBuiltinToolsForRun,
  filterBuiltinToolsForThread,
  ROUTINE_RUN_HIDDEN_TOOLS,
  SCHEDULE_TOOL_NAMES,
} from "../../tools/schedule-tools.js";
import { SKILL_TOOL_NAMES } from "../../tools/skill-tools.js";
import {
  backgroundRunToolUnavailableReason,
  computerUnavailableToolReason,
  createdRunToolUnavailableReason,
  devSandboxUnavailableReason,
  disabledBuiltinToolUnavailableReason,
  groupMessageBotUnavailableReason,
  routineRunToolUnavailableReason,
} from "./run-tool-selection.prompt.js";
import { USER_COMPUTER_SCREEN_TOOLS, USER_COMPUTER_TOOLS } from "./run-tools-user-computer.js";

export const READ_ONLY_AGENT_TOOLS = new Set([
  "computer_observe",
  "list_files",
  "list_fleet",
  "read_file",
  "read_history",
  "read_memory_archive",
  READ_MEETING_TRANSCRIPT,
  GET_TEAM_CHAT_MESSAGE_LINK,
  READ_USAGE,
  ROUTINE_ITEMS_TOOL,
  "read_email",
  "list_calendars",
  "list_calendar_events",
  "list_reminders",
  "search_notes",
  "search_contacts",
  "read_note",
  "read_mac_messages",
  "search_mac_mail",
  "read_mac_mail",
  "get_current_location",
  "search_history",
  "request_takeover",
  "run_subagent",
  "task_catalog",
  "recall_memory",
  "reflect_memory",
  "schedule_list",
  "schedule_events",
  "scratchpad_list",
  "board_tickets",
  "ticket_get",
  "collections",
  "skill_read",
  "web_search",
  "web_fetch",
  "browser_snapshot",
  "list_secrets",
  "cloud_agent_status",
  "purchase_status",
  ...DEV_WORKSPACE_READ_ONLY_TOOL_NAMES,
]);

/**
 * All a routine with its owner's computer is offered: the owner's computer, the web and the owner's
 * own answers. Everything else could hand it text the owner did not approve (mail, files, memory,
 * history, tickets, skills, connectors, other bots) or reach stored state. Once the run reads the
 * web, the owner's computer asks before every call (see userComputerGate).
 */
const OWN_PROMPT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "user_computer_list",
  ...USER_COMPUTER_TOOLS,
  "web_search",
  "web_fetch",
  "ask_user",
]);

/** The bot's own inbox, offered only in its owner's runs outside groups and channels. */
const EMAIL_INBOX_TOOL_NAMES = new Set(["read_email", "delete_email"]);

/** Offered only when the collections lab is enabled. */
const COLLECTION_TOOL_NAMES = new Set(["collections", "save_collection"]);

/** Offered only to a user who connected a wallet. */
const PURCHASE_TOOL_NAMES = new Set(["request_purchase", "purchase_status", "paid_request"]);

const MAC_APP_NAMES = new Set(macAppTools.map((tool) => tool.name));
export const BUILTIN_AGENT_TOOL_NAMES = new Set(builtinAgentTools.map((tool) => tool.name));

const CONNECTOR_PREFIX = "connector__";

function connectorAlias(route: ConnectorRoute) {
  return `${CONNECTOR_PREFIX}${route.connectorId}__${route.toolName}`;
}

export function connectorExecutionName(name: string, route?: ConnectorRoute) {
  return route && name === connectorAlias(route) ? route.toolName : name;
}

/**
 * The name a connector tool runs under in a run, or undefined when it would reach a built-in.
 * An installed tool runs by its route, so a colliding one takes the prefixed name.
 */
export function dispatchToolName(tool: ConnectorTool): string | undefined {
  // A provider cannot impersonate another route's alias or inherit its approvals.
  const reserved = tool.name.startsWith(CONNECTOR_PREFIX);
  if (
    !reserved &&
    !BUILTIN_AGENT_TOOL_NAMES.has(tool.name) &&
    !DEV_WORKSPACE_ALL_TOOL_NAMES.has(tool.name)
  )
    return tool.name;
  if (
    (reserved || MAC_APP_NAMES.has(tool.name)) &&
    tool.route?.toolName === tool.name &&
    tool.route.connectorId !== "installed"
  )
    return connectorAlias(tool.route);
  const installId = tool.route?.connectorId === "installed" ? tool.route.resourceId : undefined;
  return installId && uniquifyInstalledToolName(installId, tool.name);
}
const BUILTIN_REASON_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_AGENT_TOOL_NAMES,
  ...agentConnectionTools.map((tool) => tool.name),
]);

const FLEET_TOOL_NAMES_SET: ReadonlySet<string> = new Set(FLEET_TOOL_NAMES);

export const FLEET_WRITE_TOOL_NAMES_SET: ReadonlySet<string> = new Set(FLEET_WRITE_TOOL_NAMES);

/**
 * The creation intro asks what the bot is for and records the answer on its own profile.
 * It must not act (shell, computer, scheduling, spawning another bot, ...) before the user
 * has said what it is for. Answering its question resumes it as the user's turn, with
 * every tool (see commitAnswerRunInput).
 */
const CREATED_RUN_TOOL_NAMES = new Set(["ask_user", "update_bot"]);

/** Messaging and media tools a background run is not offered (see selectBuiltinToolsForRun). */
const BACKGROUND_DROPPED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "message_user",
  "message_bot",
  "handoff_to_bot",
  "message_agent",
  "generate_image",
  "generate_video",
  BROADCAST_TEAM_CHAT_REPLY,
  DELETE_TEAM_CHAT_MESSAGE,
]);

const PERSON_TRIGGERS: ReadonlySet<string> = new Set(PERSON_RUN_TRIGGERS);

/** Delegation stays one level deep; account settings and direct replies remain the parent's. */
export const SUBAGENT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "run_subagent",
  "spawn_bot",
  "message_user",
  "call_user",
  "end_call",
  "request_takeover",
  "update_bot",
  "update_preferences",
  "suggest_approval_rule",
  "feedback",
  BROADCAST_TEAM_CHAT_REPLY,
  DELETE_TEAM_CHAT_MESSAGE,
]);

/** Cross-owner agent connections only exist for chat-linked bots, in turns that can talk. */
export function offersAgentConnectionTools(options: {
  hasMessagingIdentity: boolean;
  crossSpaceCommunication: boolean;
  trigger: string;
}): boolean {
  return (
    options.hasMessagingIdentity &&
    options.crossSpaceCommunication &&
    !isBackgroundRunTrigger(options.trigger) &&
    options.trigger !== "created" &&
    options.trigger !== BACKGROUND_HELPER_TRIGGER
  );
}

/** Tools that would carry a private chat's words into a place other members read. */
export const PRIVATE_CHAT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "post_to_group",
  "handoff_to_bot",
  "spawn_bot",
  "ticket_create",
  "ticket_update",
  "ticket_comment",
  ...FLEET_WRITE_TOOL_NAMES,
]);

export function selectBuiltinToolsForRun(options: {
  ticketBoardEnabled?: boolean;
  calendarEnabled?: boolean;
  collectionsEnabled?: boolean;
  phoneCallsEnabled?: boolean;
  /** place_call: the owner's own chat, with telephony and a realtime voice connection. */
  placeCallsEnabled?: boolean;
  /** read_phone_call: the owner's own chat, including the wake after a call ends. */
  readPhoneCallsEnabled?: boolean;
  historyRetrievalEnabled?: boolean;
  /** See historyMyChatsAllowed; otherwise search_history offers only this chat. */
  historyMyChats?: boolean;
  /** A routine with its owner's computer: only OWN_PROMPT_ONLY_TOOLS. */
  ownPromptOnly?: boolean;
  meetingTranscriptsAvailable?: boolean;
  /** What the team chat conversation this run answers in supports; absent outside one. */
  teamChatCapabilities?: {
    broadcastReply?: boolean;
    messageLinks?: boolean;
    deleteOwnMessage?: boolean;
  };
  memoryArchiveAvailable?: boolean;
  routineItemsEnabled?: boolean;
  /** False when the bot's computer provider is unavailable (e.g. SANDBOX_PROVIDER=none). */
  computerAvailable?: boolean;
  /** True when the active computer provider supports ephemeral dev sandboxes. */
  devSandboxesAvailable?: boolean;
  graphicalToolsAllowed: boolean;
  computerScreenshotAllowed?: boolean;
  /** Page browser tools need a graphical computer (Chrome), not model vision. */
  pageBrowserAllowed?: boolean;
  groupId: string | null;
  trigger: string;
  semanticMemoryEnabled: boolean;
  /** The configured provider can forget individual facts. */
  semanticMemoryForgets?: boolean;
  /** The configured provider can answer a question from many memories. */
  semanticMemoryReflects?: boolean;
  cloudAgentEnabled?: boolean | "reply" | "launch";
  cloudAgentCleanupEnabled?: boolean;
  /** The run's user connected a payment wallet. */
  paymentWalletEnabled?: boolean;
  mediaImagesEnabled?: boolean;
  mediaVideoEnabled?: boolean;
  /** The deployment configured paid data services. */
  paidServicesEnabled?: boolean;
  /** The name of the deployment's credential proxy, when it has one. */
  credentialProxy?: string;
  messagingChannelRun: boolean;
  /** Hanging up is only offered to a turn the caller spoke on a live call. */
  voiceCall?: boolean;
  /** Built-in names this bot turned off. Unknown names are ignored. */
  disabledBuiltinTools?: readonly string[];
  fleetManagement?: boolean;
  /** False when the Space's policy keeps the run's user from creating bots. */
  createBotsAllowed?: boolean;
  /** False when the Space has no other bot to message. */
  hasTeammates?: boolean;
  onlyRequester?: boolean;
  peerIntent?: BotMessageIntent;
  /** The bot belongs to a group other than the one this run is in. */
  hasGroups?: boolean;
  /** A member's private chat, which shares nothing with a group or another group member. */
  privateChat?: boolean;
  /** A follow-up run whose source message the user wrote. */
  followUpFromUser?: boolean;
  /** The person who started this run has their desktop connected (see userComputerOwner). */
  userComputer?: boolean;
  /** Their connected desktop can look at and drive its apps. */
  userComputerScreen?: boolean;
  /** One of their paired phones lets bots read its app usage. */
  macApps?: boolean;
  phoneAppUsage?: boolean;
  /** The bot has an email address and this run is its owner's own, outside any group or channel. */
  emailInbox?: boolean;
  /** This server receives email and the bot has no address yet. */
  emailClaimable?: boolean;
  /** The inbox may be read and this server can send email. */
  emailSend?: boolean;
}) {
  const disabled = disabledBuiltinToolSet(options.disabledBuiltinTools);
  const ownerStartedRun = isOwnerStartedRun(
    options.trigger,
    Boolean(options.followUpFromUser),
    options.messagingChannelRun,
  );
  // The owner's own chat, outside any group or chat app: only the owner reads what the bot writes.
  const ownChatRun = ownerStartedRun && !options.groupId && !options.messagingChannelRun;
  // Claiming is offered only in the owner's own chat, so once the bot claims an address there it
  // can read the mail that follows, such as a sign-up code, in the same run.
  const emailClaimOffered = Boolean(options.emailClaimable) && ownChatRun;
  // A run nobody is watching is offered them too; its writes wait for the owner's approval.
  const fleetToolsOffered =
    Boolean(options.fleetManagement) && (ownerStartedRun || approvalCardExpires(options.trigger));
  const emailMailbox = Boolean(options.emailInbox) || emailClaimOffered;
  const screenshotAllowed =
    options.computerScreenshotAllowed &&
    !disabled.has("computer_observe") &&
    options.trigger !== BACKGROUND_HELPER_TRIGGER &&
    !isBackgroundRunTrigger(options.trigger);
  const builtins = builtinAgentTools.map((tool) => {
    if (
      (tool.name === "message_bot" || tool.name === "message_user") &&
      options.onlyRequester &&
      (options.peerIntent === "request" || options.peerIntent === "question")
    )
      return { ...tool, deferred: true };
    if (tool.name === "search_history" && !options.historyMyChats) return searchHistoryThisChat;
    if (tool.name === "attach_file" && screenshotAllowed) return attachFileWithScreenshot;
    if (tool.name === CONNECT_CREDENTIAL_PROXY && options.credentialProxy) {
      return connectCredentialProxyTool(options.credentialProxy);
    }
    return tool;
  });
  const offered = selectCloudAgentTools(
    selectMemoryTools(
      filterBuiltinToolsForRun(
        filterBuiltinToolsForThread(
          filterPageBrowserTools(
            filterImageReturningComputerTools(builtins, options.graphicalToolsAllowed),
            options.pageBrowserAllowed ?? options.graphicalToolsAllowed,
          ),
          options.groupId,
        ),
        options.trigger,
      ),
      options.semanticMemoryEnabled,
      Boolean(options.semanticMemoryForgets),
      Boolean(options.semanticMemoryReflects),
    ),
    options.cloudAgentEnabled ?? false,
    Boolean(options.cloudAgentCleanupEnabled),
  ).filter(
    (tool) =>
      !disabled.has(tool.name) &&
      (options.computerAvailable !== false || !COMPUTER_TOOL_NAMES.has(tool.name)) &&
      ((ownerStartedRun && options.devSandboxesAvailable === true) ||
        tool.name !== DEV_SANDBOX_TOOL) &&
      (options.trigger !== "created" || CREATED_RUN_TOOL_NAMES.has(tool.name)) &&
      (options.trigger !== BACKGROUND_HELPER_TRIGGER || !SUBAGENT_HIDDEN_TOOLS.has(tool.name)) &&
      (!FLEET_TOOL_NAMES_SET.has(tool.name) || fleetToolsOffered) &&
      (ownerStartedRun || (tool.name !== "update_preferences" && tool.name !== "feedback")) &&
      // Its card waits for the person talking to the bot; a routine or webhook has nobody to answer.
      ((ownerStartedRun && PERSON_TRIGGERS.has(options.trigger ?? "")) ||
        tool.name !== "suggest_approval_rule") &&
      (options.createBotsAllowed !== false || tool.name !== "spawn_bot") &&
      (options.paymentWalletEnabled || !PURCHASE_TOOL_NAMES.has(tool.name)) &&
      (options.mediaImagesEnabled || tool.name !== "generate_image") &&
      (options.mediaVideoEnabled || tool.name !== "generate_video") &&
      (options.paidServicesEnabled || tool.name !== "service_call") &&
      // Whoever approves the sign-up picks where this bot's calls go, so only the owner sees its
      // code, in a chat they are in: a routine's narration is not shown while it waits.
      ((Boolean(options.credentialProxy) && ownChatRun && options.trigger !== "routine") ||
        tool.name !== CONNECT_CREDENTIAL_PROXY) &&
      // Alone in its Space a bot has nobody to message. A bot it creates gets its first task
      // from spawn_bot, and its reply starts a run that offers message_bot.
      (options.hasTeammates !== false || tool.name !== "message_bot") &&
      (options.hasGroups === true || tool.name !== "post_to_group") &&
      // Outside a group a handoff names one of the bot's groups, so it needs a group the bot is in
      // or can create.
      (Boolean(options.groupId) ||
        options.hasGroups === true ||
        fleetToolsOffered ||
        tool.name !== "handoff_to_bot") &&
      (!options.privateChat || !PRIVATE_CHAT_HIDDEN_TOOLS.has(tool.name)) &&
      (options.privateChat || tool.name !== "suggest_team_learning") &&
      (options.ticketBoardEnabled ||
        (tool.name !== "board_tickets" && !tool.name.startsWith("ticket_"))) &&
      (options.calendarEnabled || tool.name !== "workspace_calendar") &&
      (options.collectionsEnabled || !COLLECTION_TOOL_NAMES.has(tool.name)) &&
      (!isBackgroundRunTrigger(options.trigger) || !BACKGROUND_DROPPED_TOOL_NAMES.has(tool.name)) &&
      (options.voiceCall || tool.name !== "end_call") &&
      (emailMailbox || !EMAIL_INBOX_TOOL_NAMES.has(tool.name)) &&
      ((emailMailbox && options.emailSend) || tool.name !== "send_email") &&
      (emailClaimOffered || tool.name !== "claim_email_address") &&
      (options.userComputer || tool.name !== "user_computer_shell") &&
      (options.userComputer || options.userComputerScreen || tool.name !== "user_computer_list") &&
      (options.userComputerScreen || !USER_COMPUTER_SCREEN_TOOLS.has(tool.name)) &&
      ((options.macApps &&
        ownChatRun &&
        (options.trigger === "user" || options.trigger === "follow_up") &&
        !options.voiceCall) ||
        !MAC_APP_NAMES.has(tool.name)) &&
      (options.phoneAppUsage || tool.name !== PHONE_APP_USAGE_TOOL) &&
      (options.routineItemsEnabled || tool.name !== ROUTINE_ITEMS_TOOL) &&
      ((options.phoneCallsEnabled && ownChatRun && !options.voiceCall) ||
        tool.name !== "call_user") &&
      (options.placeCallsEnabled || tool.name !== "place_call") &&
      (options.readPhoneCallsEnabled || tool.name !== "read_phone_call") &&
      (options.historyRetrievalEnabled ||
        !["search_history", "read_history"].includes(tool.name)) &&
      (!options.ownPromptOnly || OWN_PROMPT_ONLY_TOOLS.has(tool.name)) &&
      (options.meetingTranscriptsAvailable || tool.name !== READ_MEETING_TRANSCRIPT) &&
      (options.teamChatCapabilities?.broadcastReply || tool.name !== BROADCAST_TEAM_CHAT_REPLY) &&
      (options.teamChatCapabilities?.messageLinks || tool.name !== GET_TEAM_CHAT_MESSAGE_LINK) &&
      (options.teamChatCapabilities?.deleteOwnMessage || tool.name !== DELETE_TEAM_CHAT_MESSAGE) &&
      (options.memoryArchiveAvailable || tool.name !== "read_memory_archive") &&
      (!options.messagingChannelRun ||
        (!SCHEDULE_TOOL_NAMES.has(tool.name) &&
          !SKILL_TOOL_NAMES.has(tool.name) &&
          !COLLECTION_TOOL_NAMES.has(tool.name) &&
          ![
            "remember",
            "read_memory_archive",
            "delete_shared_memory",
            "suggest_team_learning",
            "remove_mcp_server",
            "save_memory",
            "recall_memory",
            "forget_memory",
            "reflect_memory",
            "task_catalog",
            "board_tickets",
            "workspace_calendar",
            DEV_SANDBOX_TOOL,
          ].includes(tool.name) &&
          !tool.name.startsWith("scratchpad_") &&
          !tool.name.startsWith("ticket_"))),
  );
  const routed =
    options.hasTeammates !== false && offered.some((tool) => tool.name === "create_child_routine")
      ? offered.map((tool) =>
          tool.name === "schedule_create" ? scheduleCreateWithTeammates : tool,
        )
      : offered;
  return withShellScreenTool(routed);
}

/** Tools that open this bot's own screen, in the order the shell names them. */
const SCREEN_OPENING_TOOLS = ["computer_observe", "browser_snapshot"] as const;

/** The offered tool a graphical shell command is told to open the bot's screen with. */
export function screenOpeningTool(tools: readonly { name: string }[]) {
  const offered = new Set(tools.map((tool) => tool.name));
  return SCREEN_OPENING_TOOLS.find((name) => offered.has(name));
}

/** A text-only model has no computer_observe, so the shell points it at a tool it was offered. */
function withShellScreenTool<T extends { name: string; description?: string }>(tools: T[]): T[] {
  const screenTool = screenOpeningTool(tools);
  if (screenTool === SCREEN_OPENING_TOOLS[0]) return tools;
  const description = shellDescription(screenTool);
  return tools.map((tool) => (tool.name === "shell" ? { ...tool, description } : tool));
}

export async function devSandboxAvailability(
  sandbox: DevSandboxProviderMethods,
  userId: string,
  computerKind: string,
) {
  const connection = sandbox.resolveDevSandboxConnection
    ? await bestEffort(
        "dev-sandbox.resolve_connection",
        sandbox.resolveDevSandboxConnection(userId),
      )
    : null;
  // A failed lookup returns undefined. Only a confirmed absence warrants setup advice.
  return {
    available: Boolean(connection),
    missingProvider:
      connection === null && isKnownSandboxKind(computerKind) ? computerKind : undefined,
  };
}

/**
 * Why each built-in this run was not offered is unavailable, for the model's find_tool and
 * use_tool responses. The first matching reason wins; a built-in dropped for another reason gets
 * none.
 */
export function unavailableBuiltinToolReasons(
  options: {
    groupId: string | null;
    trigger: string;
    disabledBuiltinTools?: readonly string[];
    computerAvailable?: boolean;
    sandboxProviderWithoutConnection?: string;
  },
  offered: readonly { name: string }[],
): Record<string, string> {
  const offeredNames = new Set(offered.map((tool) => tool.name));
  const disabled = disabledBuiltinToolSet(options.disabledBuiltinTools);
  const reasons: Record<string, string> = {};
  for (const name of BUILTIN_REASON_TOOL_NAMES) {
    if (offeredNames.has(name)) continue;
    if (options.trigger === "created" && !CREATED_RUN_TOOL_NAMES.has(name)) {
      reasons[name] = createdRunToolUnavailableReason(name);
    } else if (disabled.has(name)) {
      reasons[name] = disabledBuiltinToolUnavailableReason(name);
    } else if (options.computerAvailable === false && COMPUTER_TOOL_NAMES.has(name)) {
      reasons[name] = computerUnavailableToolReason(name);
    } else if (name === DEV_SANDBOX_TOOL && options.sandboxProviderWithoutConnection) {
      reasons[name] = devSandboxUnavailableReason(options.sandboxProviderWithoutConnection);
    } else if (options.groupId && name === "message_bot") {
      reasons[name] = groupMessageBotUnavailableReason(offeredNames.has("handoff_to_bot"));
    } else if (isBackgroundRunTrigger(options.trigger) && BACKGROUND_DROPPED_TOOL_NAMES.has(name)) {
      reasons[name] = backgroundRunToolUnavailableReason(name, offeredNames.has("ticket_comment"));
    } else if (options.trigger === "routine" && ROUTINE_RUN_HIDDEN_TOOLS.has(name)) {
      reasons[name] = routineRunToolUnavailableReason(name);
    }
  }
  return reasons;
}

export const PAGE_BROWSER_TOOL_NAMES = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
]);

/** Built-in tools that run on, read from, or write to the bot's own computer. */
export const COMPUTER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "computer_observe",
  "computer_act",
  ...PAGE_BROWSER_TOOL_NAMES,
  "open_path",
  "launch_app",
  "list_files",
  "read_file",
  "write_file",
  "shell",
  DEV_SANDBOX_TOOL,
  "attach_file",
  "render_plot",
  "request_takeover",
]);

export function filterPageBrowserTools<T extends { name: string }>(
  tools: T[],
  pageBrowserAllowed: boolean,
): T[] {
  if (pageBrowserAllowed) return tools;
  return tools.filter((tool) => !PAGE_BROWSER_TOOL_NAMES.has(tool.name));
}

/** The fleet tools this run was offered, the same decision as tool selection. */
export function offeredFleetTools(tools: readonly { name: string }[]): string[] {
  return tools.map((tool) => tool.name).filter((name) => FLEET_TOOL_NAMES_SET.has(name));
}

const FOLLOW_UP_TOOL_NAMES = [
  "scratchpad_add",
  "scratchpad_complete",
  "schedule_create",
  "schedule_cancel",
];

/**
 * Whether this run can set its own follow-ups. Only a conversation the owner started can tell
 * what is still open with them; a routine, webhook, channel, subagent or hand-off from another
 * bot cannot.
 */
export function followUpsOffered(
  tools: readonly { name: string }[],
  ownerStartedRun: boolean,
  trigger: string,
): boolean {
  return (
    ownerStartedRun &&
    trigger !== "routine" &&
    FOLLOW_UP_TOOL_NAMES.every((name) => tools.some((tool) => tool.name === name))
  );
}

export function selectDevTaskBuiltinTools(options: {
  trigger: string;
  historyRetrievalEnabled: boolean;
  disabledBuiltinTools?: readonly string[] | null;
}): ConnectorTool[] {
  const isHelper = options.trigger === BACKGROUND_HELPER_TRIGGER;
  const allowSubagents =
    !isHelper && options.trigger !== HELPER_RESULT_TRIGGER && isConversationalRun(options.trigger);
  const allowedBuiltins: ReadonlySet<string> = new Set([
    "ask_user",
    "skill_read",
    "read_history",
    "search_history",
    ...(allowSubagents ? ["run_subagent"] : []),
  ]);
  const baseBuiltins = selectBuiltinToolsForRun({
    historyRetrievalEnabled: options.historyRetrievalEnabled,
    historyMyChats: false,
    graphicalToolsAllowed: false,
    groupId: null,
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
    trigger: options.trigger,
    disabledBuiltinTools: options.disabledBuiltinTools ?? undefined,
  }).filter((tool) => allowedBuiltins.has(tool.name));
  return [
    ...baseBuiltins,
    ...devWorkspaceReadOnlyTools,
    ...(isHelper ? [] : devWorkspaceWriteTools),
  ];
}
