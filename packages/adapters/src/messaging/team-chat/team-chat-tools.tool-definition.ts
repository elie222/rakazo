import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const BROADCAST_TEAM_CHAT_REPLY = "broadcast_team_chat_reply";
export const GET_TEAM_CHAT_MESSAGE_LINK = "get_team_chat_message_link";
export const DELETE_TEAM_CHAT_MESSAGE = "delete_team_chat_message";

export const TEAM_CHAT_TOOL_NAMES = [
  BROADCAST_TEAM_CHAT_REPLY,
  GET_TEAM_CHAT_MESSAGE_LINK,
  DELETE_TEAM_CHAT_MESSAGE,
] as const;

/** Bounds one reply; each platform splits it into the parts it accepts. */
const BROADCAST_MAX_LENGTH = 12_000;

export const broadcastTeamChatReplyArgs = z.object({
  message: z.string().trim().min(1).max(BROADCAST_MAX_LENGTH),
});

export const teamChatMessageArgs = z.object({
  message_id: z.string().trim().min(1).max(128).optional(),
});

export const broadcastTeamChatReplyTool: ConnectorTool = {
  name: BROADCAST_TEAM_CHAT_REPLY,
  description:
    "Post your reply in this team chat thread and also show it in the channel. Use only when asked to share the reply in the channel. Afterwards reply NO_RESPONSE unless the thread needs more.",
  inputSchema: z.toJSONSchema(broadcastTeamChatReplyArgs, { io: "input" }),
};

export const getTeamChatMessageLinkTool: ConnectorTool = {
  name: GET_TEAM_CHAT_MESSAGE_LINK,
  description:
    "Get a link to a message in this team chat conversation. Omit message_id for the message you are answering.",
  inputSchema: z.toJSONSchema(teamChatMessageArgs, { io: "input" }),
  readOnly: true,
};

export const deleteTeamChatMessageTool: ConnectorTool = {
  name: DELETE_TEAM_CHAT_MESSAGE,
  description:
    "Delete a message you posted in this team chat conversation, when the person it was written for or your owner asks. Omit message_id for your latest one.",
  inputSchema: z.toJSONSchema(teamChatMessageArgs, { io: "input" }),
};

export const teamChatTools = [
  broadcastTeamChatReplyTool,
  getTeamChatMessageLinkTool,
  deleteTeamChatMessageTool,
];
