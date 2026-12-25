import type { ConnectorTool } from "@rakazo/adapter-kit";
import { FLEET_TOOL_NAMES } from "@rakazo/contracts";
import { readUsageTool } from "../billing/read-usage.tool-definition.js";
import { devSandboxToolDefinition } from "../computers/dev-sandboxes/dev-sandbox.tool-definition.js";
import { connectCredentialProxyTool } from "../credential-proxy/credential-proxy.tool-definition.js";
import { phoneAppUsageTool } from "../devices/tools/phone-app-usage.tool-definition.js";
import { macMessagesTools } from "../mac-messages/mac-messages.tool-definition.js";
import { meetingTranscriptTool } from "../meetings/meeting-chat.tool-definition.js";
import { teamChatTools } from "../messaging/team-chat/team-chat-tools.tool-definition.js";
import { personalCalendarTools } from "../personal-calendar/personal-calendar.tool-definition.js";
import { personalContactsTools } from "../personal-contacts/personal-contacts.tool-definition.js";
import { personalLocationTools } from "../personal-location/personal-location.tool-definition.js";
import { personalMailTools } from "../personal-mail/personal-mail.tool-definition.js";
import { personalNotesTools } from "../personal-notes/personal-notes.tool-definition.js";
import { phoneAlarmTools } from "../phone-alarms/phone-alarms.tool-definition.js";
import { routineItemsTool } from "../routines/items/routine-items.tool-definition.js";
import { FIND_TOOL, USE_TOOL } from "./bridge-tool-names.js";
import { collectionToolDefinitions } from "./builtin-collections.tool-definition.js";
import { computerTools } from "./builtin-computer.tool-definition.js";
import { conversationTools } from "./builtin-conversation.tool-definition.js";
import { fleetTools } from "./builtin-fleet.tool-definition.js";
import { memoryTools } from "./builtin-memory.tool-definition.js";
import { serviceTools } from "./builtin-services.tool-definition.js";
import { workTools } from "./builtin-work.tool-definition.js";

export const DELEGATION_TOOL_NAMES = new Set<string>([
  "run_subagent",
  "stop_subagent",
  "spawn_bot",
  "archive_bot",
  "message_group",
  "message_bot",
  ...FLEET_TOOL_NAMES,
]);

export const macAppTools = [
  ...personalNotesTools,
  ...macMessagesTools,
  ...personalContactsTools,
  ...personalMailTools,
  ...personalLocationTools,
];

export const builtinAgentTools: ConnectorTool[] = [
  ...computerTools,
  devSandboxToolDefinition,
  ...conversationTools,
  meetingTranscriptTool,
  ...teamChatTools,
  routineItemsTool,
  ...serviceTools,
  connectCredentialProxyTool(),
  ...memoryTools,
  ...workTools,
  ...collectionToolDefinitions,
  ...personalCalendarTools,
  ...phoneAlarmTools,
  phoneAppUsageTool,
  readUsageTool,
  ...macAppTools,
  ...fleetTools,
];

export { FIND_TOOL, USE_TOOL };

/** The two tools that reach built-ins left out of the tool list; `nameIndex` lists those by area. */
export function bridgeToolDefinitions(
  nameIndex: string,
  paidServices: boolean,
): [ConnectorTool, ConnectorTool] {
  return [
    {
      name: FIND_TOOL,
      description: `Find tools, connectable apps, MCP servers, and paid services by name or capability query. Each result's next is the tool to call.${nameIndex ? `\n${nameIndex}` : ""}`,
      inputSchema: {
        type: "object",
        properties: {
          names: { type: "array", items: { type: "string" }, maxItems: 5 },
          query: { type: "string", maxLength: 200, description: "Words describing the task" },
          ...(paidServices && {
            source: {
              type: "string",
              enum: ["paid_services"],
              description: "Limit the search to paid services.",
            },
          }),
        },
      },
      readOnly: true,
    },
    {
      name: USE_TOOL,
      description: "Run a tool loaded by find_tool. Reload it each turn, even if used before.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object", description: "Arguments matching its parameters" },
        },
        required: ["name", "arguments"],
      },
    },
  ];
}

/** The switch into computer mode for the main model, or back out of it for the computer model. */
export function computerModeToolDefinition(entering: boolean): ConnectorTool {
  const field = entering ? "goal" : "summary";
  return {
    name: entering ? "enter_computer_mode" : "leave_computer_mode",
    description: entering
      ? "Hand off a concrete GUI goal to computer mode before any browser or desktop action. Call this alone; computer mode continues in the same run."
      : "Finish computer work and return a summary to the main model in this same run. Call this alone.",
    inputSchema: {
      type: "object",
      properties: { [field]: { type: "string", minLength: 1 } },
      required: [field],
      additionalProperties: false,
    },
    readOnly: true,
  };
}

/** Agent-connection tools, exposed only when the messaging surface is enabled. */
export const agentConnectionTools: ConnectorTool[] = [
  {
    name: "connect_agent",
    description:
      "Request a standing connection to another person's agent by their owner's chat address. The other owner must approve before either agent can message the other. Only for agents whose owner messaged the deployment's chat line.",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          description:
            "The owner's address on the chat surface: an E.164 phone number (e.g. +15551234567) or platform user id.",
        },
      },
      required: ["address"],
    },
  },
  {
    name: "respond_agent_connection",
    description:
      "Approve or decline the newest pending agent connection request addressed to you. Use only on your owner's explicit instruction.",
    inputSchema: {
      type: "object",
      properties: {
        accept: { type: "boolean", description: "true to approve, false to decline." },
      },
      required: ["accept"],
    },
  },
  {
    name: "message_agent",
    description:
      "Send a useful update, question, or result to another person's agent over an approved connection. Delivery is async and does not end your turn. Continue independent work; do not poll or send ack-only messages.",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          description:
            "Chat address (phone number or platform user id) of the connected agent's owner.",
        },
        message: { type: "string", description: "What to send." },
      },
      required: ["address", "message"],
    },
  },
];
