import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const BROADCAST_TEAM_CHAT_REPLY = "broadcast_team_chat_reply";
export const GET_TEAM_CHAT_MESSAGE_LINK = "get_team_chat_message_link";
export const DELETE_TEAM_CHAT_MESSAGE = "delete_team_chat_message";

/** Bounds one reply; each platform splits it into the parts it accepts. */
const BROADCAST_MAX_LENGTH = 12_000;

export const broadcastTeamChatReplyArgs = z.object({
  message: z.string().trim().min(1).max(BROADCAST_MAX_LENGTH),
});

export const teamChatMessageArgs = z.object({
  message_id: z.string().trim().min(1).max(128).optional(),
});

const broadcastTeamChatReplyTool: ConnectorTool = {
  name: BROADCAST_TEAM_CHAT_REPLY,
  description:
    "Post your reply in this thread and in its channel, only when asked to share it there. Then reply NO_RESPONSE unless more is needed.",
  inputSchema: z.toJSONSchema(broadcastTeamChatReplyArgs, { io: "input" }),
};

const getTeamChatMessageLinkTool: ConnectorTool = {
  name: GET_TEAM_CHAT_MESSAGE_LINK,
  description:
    "Link to a message in this conversation. Omit message_id for the one you are answering.",
  inputSchema: z.toJSONSchema(teamChatMessageArgs, { io: "input" }),
  readOnly: true,
};

const deleteTeamChatMessageTool: ConnectorTool = {
  name: DELETE_TEAM_CHAT_MESSAGE,
  description:
    "Delete a message you posted here when the person it was for or your owner asks. Omit message_id for your latest.",
  inputSchema: z.toJSONSchema(teamChatMessageArgs, { io: "input" }),
};

export const teamChatTools = [
  broadcastTeamChatReplyTool,
  getTeamChatMessageLinkTool,
  deleteTeamChatMessageTool,
];
