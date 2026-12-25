import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import {
  asRecord,
  defineMessagingPlatform,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";

/** The Teams connector calls that name a channel. They need no Microsoft Graph permission. */
interface TeamsRoomApi {
  teams: {
    getById(teamId: string): Promise<{ name?: string }>;
    getConversations(teamId: string): Promise<Array<{ id?: string; name?: string }>>;
  };
}

/**
 * Single-tenant credentials keep enterprise installations scoped to their tenant, so every room
 * is in that one tenant.
 */
export const teamsMessaging = defineMessagingPlatform({
  env: {
    teamsAppId: { name: "TEAMS_APP_ID", required: true },
    teamsAppPassword: { name: "TEAMS_APP_PASSWORD", required: true },
    teamsAppTenantId: { name: "TEAMS_APP_TENANT_ID", required: true },
  },
  mount(env) {
    const config = {
      appId: env.teamsAppId,
      appPassword: env.teamsAppPassword,
      appTenantId: env.teamsAppTenantId,
      appType: "SingleTenant" as const,
    };
    let roomApi: ((serviceUrl: string) => TeamsRoomApi) | undefined;
    /** Each channel's team, which Teams names only in the message itself. */
    const teamOfChannel = new Map<string, string>();
    const names = new Map<string, string>();
    const adapter = lazyChatAdapter("teams", async () => {
      const { TeamsAdapter } = await import("@chat-adapter/teams");
      class NamingTeamsAdapter extends TeamsAdapter {
        roomApi = (serviceUrl: string): TeamsRoomApi => this.app.apiFor(serviceUrl);
      }
      const teams = new NamingTeamsAdapter(config);
      boundInboundMarkdown(teams);
      roomApi = teams.roomApi;
      return teams;
    });
    return {
      provider: "teams",
      capabilities: { direct: true, groups: true, receipt: "typing", teamRooms: true },
      adapter,
      channelName: (raw) => {
        const activity = asRecord(raw) ?? {};
        const channelData = asRecord(activity.channelData) ?? {};
        return (
          stringField(asRecord(channelData.channel) ?? {}, "name") ??
          stringField(asRecord(activity.conversation) ?? {}, "name") ??
          null
        );
      },
      fetchChannelName: async (threadId) => {
        const { conversationId, serviceUrl } = adapter.decodeThreadId(threadId) as {
          conversationId: string;
          serviceUrl: string;
        };
        const room = roomId(conversationId);
        const known = names.get(room);
        const teamId = teamOfChannel.get(room);
        if (known || !roomApi || !teamId) return known ?? null;
        const name = await channelLabel(roomApi(serviceUrl), room, teamId);
        if (name) names.set(room, name);
        return name;
      },
      enrichTeamRoom: (raw, base) => {
        const activity = asRecord(raw) ?? {};
        const conversationId = stringField(asRecord(activity.conversation) ?? {}, "id");
        if (base.isDirect || !conversationId) return {};
        const room = roomId(conversationId);
        const teamId = stringField(asRecord(asRecord(activity.channelData)?.team) ?? {}, "id");
        if (teamId) teamOfChannel.set(room, teamId);
        const from = asRecord(activity.from) ?? {};
        const senderIsBot =
          stringField(from, "role") === "bot" ||
          Boolean(stringField(from, "id")?.startsWith("28:"));
        return {
          workspaceId: env.teamsAppTenantId,
          conversationKey: room,
          // Teams keeps a channel thread in the conversation id, so the whole id is the thread.
          replyThreadId: room === conversationId ? null : base.threadId,
          senderIsBot,
          kind: base.mentionsBot && !senderIsBot ? "mention" : "ambient",
        } satisfies Partial<MessagingInboundMessage>;
      },
    };
  },
});

/** A channel's or group chat's own id, without the thread a channel message is in. */
function roomId(conversationId: string): string {
  return conversationId.split(";", 1)[0]!;
}

/** "Team / Channel". */
async function channelLabel(
  api: TeamsRoomApi,
  room: string,
  teamId: string,
): Promise<string | null> {
  const [team, channels] = await Promise.all([
    api.teams.getById(teamId),
    api.teams.getConversations(teamId),
  ]);
  const channel = channels.find(({ id }) => id === room);
  // Teams leaves out the name of a team's first channel, which is always General.
  const channelName = channel && (channel.name ?? "General");
  return [team.name, channelName].filter(Boolean).join(" / ") || null;
}
