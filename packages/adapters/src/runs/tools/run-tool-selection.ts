import type { ConnectorRoute, ConnectorTool, DevSandboxProviderMethods } from "@rakazo/adapter-kit";
import type { BotMessageIntent, TeamChatAccess } from "@rakazo/contracts";
import {
  disabledBuiltinToolSet,
  FLEET_TOOL_NAMES,
  FLEET_WRITE_TOOL_NAMES,
} from "@rakazo/contracts";
import {
  approvalCardExpires,
  BACKGROUND_HELPER_TRIGGER,
  isBackgroundRunTrigger,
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
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { selectMemoryTools } from "../../memory/memory-tools.js";
import {
  BROADCAST_TEAM_CHAT_REPLY,
  DELETE_TEAM_CHAT_MESSAGE,
  GET_TEAM_CHAT_MESSAGE_LINK,
  REPLY_BUSINESS_CHAT,
} from "../../messaging/team-chat/team-chat-tools.tool-definition.js";
import { filterImageReturningComputerTools } from "../../models/model-vision.js";
import {
  agentConnectionTools,
  builtinAgentTools,
  macAppTools,
} from "../../tools/builtin.tool-definition.js";
import {
  attachFileWithScreenshot,
  shellDescription,
} from "../../tools/builtin-computer.tool-definition.js";
import { messageUserFromDelegatedTurn } from "../../tools/builtin-conversation.tool-definition.js";
import {
  EMAIL_ADDRESS_SETUP,
  searchHistoryThisChat,
} from "../../tools/builtin-memory.tool-definition.js";
import { scheduleCreateWithTeammates } from "../../tools/builtin-work.tool-definition.js";
import { uniquifyInstalledToolName } from "../../tools/lazy-tool-catalog.js";
import { filterBuiltinToolsForThread } from "../../tools/schedule-tools.js";
import {
  backgroundRunToolUnavailableReason,
  computerUnavailableToolReason,
  createdRunToolUnavailableReason,
  devSandboxUnavailableReason,
  disabledBuiltinToolUnavailableReason,
  groupMessageBotUnavailableReason,
} from "./run-tool-selection.prompt.js";
import { USER_COMPUTER_SCREEN_TOOLS } from "./run-tools-user-computer.js";

export const READ_ONLY_AGENT_TOOLS = new Set([
  "computer_observe",
  "list_bots",
  "list_files",
  "read_file",
  "read_history",
  READ_MEETING_TRANSCRIPT,
  GET_TEAM_CHAT_MESSAGE_LINK,
  READ_USAGE,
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
  "stop_subagent",
  "task_catalog",
  "recall_memory",
  "reflect_memory",
  "schedule_list",
  "schedule_events",
  "scratchpad_list",
  "collections",
  "skill_read",
  "web_search",
  "web_fetch",
  "browser_snapshot",
  "list_secrets",
  "cloud_agent_status",
  "purchase_status",
]);

/** The bot's own inbox, offered only in its owner's runs outside groups and channels. */
const EMAIL_INBOX_TOOL_NAMES = new Set(["read_email", "delete_email"]);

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
  if (!reserved && !BUILTIN_AGENT_TOOL_NAMES.has(tool.name)) return tool.name;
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
  "message_group",
  "message_agent",
  "generate_image",
  "generate_video",
  BROADCAST_TEAM_CHAT_REPLY,
  REPLY_BUSINESS_CHAT,
  DELETE_TEAM_CHAT_MESSAGE,
]);

const PERSON_TRIGGERS: ReadonlySet<string> = new Set(PERSON_RUN_TRIGGERS);

/** Delegation stays one level deep; account settings and direct replies remain the parent's. */
export const SUBAGENT_HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "run_subagent",
  "stop_subagent",
  "spawn_bot",
  "message_user",
  "call_user",
  "end_call",
  "request_takeover",
  "update_bot",
  "update_preferences",
  "suggest_approval_rule",
  "diagnose",
  "feedback",
  BROADCAST_TEAM_CHAT_REPLY,
  REPLY_BUSINESS_CHAT,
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
  "message_group",
  "spawn_bot",
  ...FLEET_WRITE_TOOL_NAMES,
]);

export function disabledToolsForTurn(saved: readonly string[] | undefined, splitDelivery: boolean) {
  const disabledBuiltinTools = disabledBuiltinToolSet(saved);
  // Only this turn is isolated. Keep the bot's saved tool settings intact.
  if (splitDelivery) {
    disabledBuiltinTools.add("remember");
    disabledBuiltinTools.add("read_memory_archive");
    disabledBuiltinTools.add("delete_shared_memory");
    disabledBuiltinTools.add("task_catalog");
    disabledBuiltinTools.add("schedule_list");
    for (const name of BUILTIN_AGENT_TOOL_NAMES) {
      if (name.startsWith("scratchpad_")) disabledBuiltinTools.add(name);
    }
  }
  return disabledBuiltinTools;
}

/**
 * Built-in tools a run started by someone other than the bot's owner (a shared channel or team
 * chat) may use. Everything else—the bot's computer, private pages, bot profile and settings,
 * secrets, personal apps, memory, routines, skills, billing, fleet, and stop_subagent (which lists
 * helpers on the shared thread)—stays hidden by default so new built-ins cannot leak into shared
 * channels. Delegated helpers inherit this same allowlist through loadRunOrigin.
 */
export const NON_OWNER_CHAT_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "search_history",
  "read_history",
  "show_products",
  "message_user",
  "run_subagent",
  BROADCAST_TEAM_CHAT_REPLY,
  REPLY_BUSINESS_CHAT,
  GET_TEAM_CHAT_MESSAGE_LINK,
  DELETE_TEAM_CHAT_MESSAGE,
]);

/**
 * Additional read-only knowledge tools offered in a team-chat room whose owner opted into
 * sharing the bot's knowledge (memory, notes, skills, collections, and pages) with others.
 */
export const NON_OWNER_CHAT_KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set([
  "recall_memory",
  "reflect_memory",
  "scratchpad_list",
  "skill_read",
  "collections",
  "save_page",
]);

export function selectBuiltinToolsForRun(options: {
  calendarEnabled?: boolean;
  phoneCallsEnabled?: boolean;
  /** place_call: the owner's own chat, with telephony and a realtime voice connection. */
  placeCallsEnabled?: boolean;
  /** read_phone_call: the owner's own chat, including the wake after a call ends. */
  readPhoneCallsEnabled?: boolean;
  historyRetrievalEnabled?: boolean;
  /** See historyMyChatsAllowed; otherwise search_history offers only this chat. */
  historyMyChats?: boolean;
  meetingTranscriptsAvailable?: boolean;
  /** What the team chat conversation this run answers in supports; absent outside one. */
  teamChatCapabilities?: {
    broadcastReply?: boolean;
    businessReply?: boolean;
    messageLinks?: boolean;
    deleteOwnMessage?: boolean;
  };
  nativeMemoryEnabled?: boolean;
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
  /** Non-owner access granted by the room's policy ("channel" by default). */
  teamChatAccess?: TeamChatAccess;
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
  const emailClaimOffered =
    Boolean(options.emailClaimable) && ownChatRun && !disabled.has("claim_email_address");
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
    if (options.trigger === "bot_message") {
      // Keep delegated tool surfaces identical across peer intents (request/question/result/status)
      // so switching intents on the same thread does not invalidate prompt caches.
      if (tool.name === "message_bot" && options.onlyRequester) return { ...tool, deferred: true };
      if (tool.name === "message_user") return messageUserFromDelegatedTurn;
    }
    // In a group chat, message_group is the only way to hand off to a teammate; outside a group it is deferred.
    if (tool.name === "message_group" && options.groupId) return { ...tool, deferred: false };
    // The creation intro only offers ask_user and update_bot, so list update_bot directly.
    if (tool.name === "update_bot" && options.trigger === "created")
      return { ...tool, deferred: false };
    if (tool.name === "send_email" && emailClaimOffered)
      return { ...tool, description: `${EMAIL_ADDRESS_SETUP} ${tool.description}` };
    if (tool.name === "search_history" && !options.historyMyChats) return searchHistoryThisChat;
    if (tool.name === "attach_file" && screenshotAllowed) return attachFileWithScreenshot;
    if (tool.name === CONNECT_CREDENTIAL_PROXY && options.credentialProxy) {
      return connectCredentialProxyTool(options.credentialProxy);
    }
    return tool;
  });
  const offered = selectCloudAgentTools(
    selectMemoryTools(
      filterBuiltinToolsForThread(
        filterPageBrowserTools(
          filterImageReturningComputerTools(builtins, options.graphicalToolsAllowed),
          options.pageBrowserAllowed ?? options.graphicalToolsAllowed,
        ),
        options.groupId,
      ),
      options.semanticMemoryEnabled,
      Boolean(options.semanticMemoryForgets),
      Boolean(options.semanticMemoryReflects),
      options.nativeMemoryEnabled,
    ),
    options.cloudAgentEnabled ?? false,
    Boolean(options.cloudAgentCleanupEnabled),
  ).filter(
    (tool) =>
      !disabled.has(tool.name) &&
      (tool.name !== "browser_run" || !disabled.has("shell")) &&
      (options.computerAvailable !== false || !COMPUTER_TOOL_NAMES.has(tool.name)) &&
      ((ownerStartedRun && options.devSandboxesAvailable === true) ||
        tool.name !== DEV_SANDBOX_TOOL) &&
      (options.trigger !== "created" || CREATED_RUN_TOOL_NAMES.has(tool.name)) &&
      (options.trigger !== BACKGROUND_HELPER_TRIGGER || !SUBAGENT_HIDDEN_TOOLS.has(tool.name)) &&
      (!FLEET_TOOL_NAMES_SET.has(tool.name) || fleetToolsOffered) &&
      (tool.name !== "diagnose" || (ownChatRun && options.trigger === "user")) &&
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
      // Outside a group message_group names one of the bot's groups, so it needs a group the bot
      // is in or can create.
      (Boolean(options.groupId) ||
        options.hasGroups === true ||
        fleetToolsOffered ||
        tool.name !== "message_group") &&
      (!options.privateChat || !PRIVATE_CHAT_HIDDEN_TOOLS.has(tool.name)) &&
      (options.privateChat || tool.name !== "suggest_team_learning") &&
      (options.calendarEnabled || tool.name !== "workspace_calendar") &&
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
      ((options.phoneCallsEnabled && ownChatRun && !options.voiceCall) ||
        tool.name !== "call_user") &&
      (options.placeCallsEnabled || tool.name !== "place_call") &&
      (options.readPhoneCallsEnabled || tool.name !== "read_phone_call") &&
      (options.historyRetrievalEnabled ||
        !["search_history", "read_history"].includes(tool.name)) &&
      (options.meetingTranscriptsAvailable || tool.name !== READ_MEETING_TRANSCRIPT) &&
      (options.teamChatCapabilities?.broadcastReply || tool.name !== BROADCAST_TEAM_CHAT_REPLY) &&
      (options.teamChatCapabilities?.businessReply || tool.name !== REPLY_BUSINESS_CHAT) &&
      (options.teamChatCapabilities?.messageLinks || tool.name !== GET_TEAM_CHAT_MESSAGE_LINK) &&
      (options.teamChatCapabilities?.deleteOwnMessage || tool.name !== DELETE_TEAM_CHAT_MESSAGE) &&
      (!options.messagingChannelRun ||
        NON_OWNER_CHAT_ALLOWED_TOOLS.has(tool.name) ||
        (Boolean(options.teamChatAccess && options.teamChatAccess !== "channel") &&
          NON_OWNER_CHAT_KNOWLEDGE_TOOLS.has(tool.name))),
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
    } else if (disabled.has(name) || (name === "browser_run" && disabled.has("shell"))) {
      reasons[name] = disabledBuiltinToolUnavailableReason(
        name === "browser_run" && !disabled.has(name) ? "shell" : name,
      );
    } else if (options.computerAvailable === false && COMPUTER_TOOL_NAMES.has(name)) {
      reasons[name] = computerUnavailableToolReason(name);
    } else if (name === DEV_SANDBOX_TOOL && options.sandboxProviderWithoutConnection) {
      reasons[name] = devSandboxUnavailableReason(options.sandboxProviderWithoutConnection);
    } else if (options.groupId && name === "message_bot") {
      reasons[name] = groupMessageBotUnavailableReason(offeredNames.has("message_group"));
    } else if (isBackgroundRunTrigger(options.trigger) && BACKGROUND_DROPPED_TOOL_NAMES.has(name)) {
      reasons[name] = backgroundRunToolUnavailableReason(name, offeredNames.has("ticket_comment"));
    }
  }
  return reasons;
}

export const PAGE_BROWSER_TOOL_NAMES = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_run",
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
  "scratchpad_update",
  "schedule_create",
  "schedule_cancel",
];

/**
 * Whether this run can set its own follow-ups. Runs the owner started (including their routines)
 * can track open items and schedule follow-ups; webhooks, channels, subagents, and hand-offs from
 * other bots cannot.
 */
export function followUpsOffered(
  tools: readonly { name: string }[],
  ownerStartedRun: boolean,
): boolean {
  return (
    ownerStartedRun &&
    FOLLOW_UP_TOOL_NAMES.every((name) => tools.some((tool) => tool.name === name))
  );
}
