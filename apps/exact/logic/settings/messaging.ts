import { messagingChatApps, messagingProviderName } from "@rakazo/core/messaging-providers";
import { messagingRequests } from "@rakazo/core/messaging-requests";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

type Overview = Result<"messagingOverview">;

function appName(provider: string): string {
  const name = messagingProviderName(provider);
  return name === provider ? "Messaging app" : name;
}

export const messagingSources: Pick<
  Sources,
  "messagingOverview" | "issueMessagingCode" | "startMessagingInstall" | "changeMessaging"
> = {
  messagingOverview: async ([spaceId], store): Promise<Overview> => {
    const options = { space: spaceId || undefined };
    const [status, saved, channels, connections] = await Promise.all([
      rpc(store, "messaging/status", { includeLinkableBots: true }, options),
      rpc(store, "messaging/installations/list", undefined, options),
      rpc(store, "messaging/channels/list", undefined, options),
      rpc(store, "messaging/connections/list", undefined, options),
    ]);
    const providers = status.enabled ? status.providers : [];
    const { installable, installProviders, linkProviders, otherIdentities } = messagingChatApps({
      providers,
      installAvailable: saved.available,
      installations: saved.installations,
      identities: status.identities,
    });
    const { invites, connectionRequests } = messagingRequests({ status, channels, connections });
    const claimedBots = new Set(status.identities.map((identity) => identity.botId));
    const bots =
      status.linkableBots ??
      (await rpc(store, "spaces/list", {}, options)).spaces.flatMap((space) =>
        space.bots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          spaceId: space.id,
          spaceName: space.name,
        })),
      );
    const showSpaces = new Set(bots.map((bot) => bot.spaceId)).size > 1;
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    const optionsForLink = bots
      .filter((bot) => !claimedBots.has(bot.id))
      .map((bot) => ({
        id: bot.id,
        spaceId: bot.spaceId,
        name: showSpaces ? `${bot.name} · ${bot.spaceName}` : bot.name,
      }));
    const apps = [
      ...new Set([
        ...installProviders,
        ...linkProviders,
        ...otherIdentities.map((i) => i.provider),
      ]),
    ];
    return {
      loaded: true,
      bots: optionsForLink,
      linkedBots: [...claimedBots],
      hasWorkspaceBot: status.hasWorkspaceBot ?? bots.some((bot) => bot.spaceId === spaceId),
      apps: apps.map((provider) => {
        const installations = saved.installations.filter((row) => row.provider === provider);
        const workspaceOnly =
          installProviders.includes(provider) && !linkProviders.includes(provider);
        return {
          id: provider,
          name: appName(provider),
          address: status.addresses?.[provider] ?? "",
          installable: installable.includes(provider),
          workspaceDms: providers.includes(provider),
          workspaceOnly,
          linkable:
            linkProviders.includes(provider) ||
            (saved.personalLinkAvailable === true &&
              providers.includes(provider) &&
              installProviders.includes(provider)),
          identities: status.identities
            .filter((row) => row.provider === provider)
            .map((row) => ({
              id: row.id,
              label: [row.address, row.botName].filter(Boolean).join(" · "),
              botId: row.botId,
              workspaceSpaceId: row.workspaceSpaceId ?? (workspaceOnly ? spaceId : ""),
            })),
          installations: installations.map((row) => ({
            id: row.id,
            label: [row.workspaceName, row.botName ?? names.get(row.botId)]
              .filter(Boolean)
              .join(" · "),
            botId: row.botId,
            workspaceSpaceId: spaceId,
          })),
        };
      }),
      requests: [
        ...invites.map(({ channel, agent }) => ({
          id: channel.id,
          kind: "channel",
          title: channel.name || "Group invitation",
          detail: [appName(channel.provider), agent].filter(Boolean).join(" · "),
        })),
        ...connectionRequests.map(({ connection, agent }) => ({
          id: connection.id,
          kind: "connection",
          title: connection.peerBotName || "Bot connection",
          detail: [connection.peerOwnerLabel, agent].filter(Boolean).join(" · "),
        })),
      ],
      groups: channels
        .filter((channel) => channel.status === "approved")
        .map((channel) => ({
          id: channel.id,
          title: channel.name || "Group",
          detail: appName(channel.provider),
        })),
      connections: connections
        .filter(
          (connection) =>
            connection.status === "approved" ||
            (connection.status === "pending" && !connection.incoming),
        )
        .map((connection) => ({
          id: connection.id,
          title: connection.peerBotName || "Bot connection",
          detail: [connection.peerOwnerLabel, connection.status === "pending" ? "Pending" : ""]
            .filter(Boolean)
            .join(" · "),
        })),
    };
  },
  issueMessagingCode: async ([spaceId, botId, rowId], store) => {
    let code = "";
    let expiresAt = 0;
    let shared = false;
    const { error } = await reply(async () => {
      if (!spaceId) throw new Refusal("Choose a Space first.");
      const issued = await rpc(store, "messaging/link/start", { botId }, { space: spaceId });
      code = issued.code;
      expiresAt = Date.parse(issued.expiresAt) || 0;
      shared = issued.shared === true;
    });
    return { spaceId, rowId, botId, code, expiresAt, shared, error };
  },
  startMessagingInstall: async ([spaceId], store) => {
    let url = "";
    const { error } = await reply(async () => {
      if (!spaceId) throw new Refusal("Choose a Space first.");
      const result = await rpc(store, "messaging/installations/start", {}, { space: spaceId });
      const target = new URL(result.url);
      if (target.protocol !== "https:" || target.username || target.password)
        throw new Refusal("Can’t open the workspace connection.");
      url = target.href;
    });
    return { url, error };
  },
  changeMessaging: ([spaceId, kind, id, accept], store) =>
    reply(async () => {
      const options = { space: spaceId };
      switch (kind) {
        case "channel":
          await rpc(store, "messaging/channels/respond", { membershipId: id, accept }, options);
          break;
        case "connection":
          await rpc(store, "messaging/connections/respond", { connectionId: id, accept }, options);
          break;
        case "unlink":
          await rpc(store, "messaging/identities/unlink", { identityId: id }, options);
          break;
        case "disconnect":
          await rpc(store, "messaging/installations/remove", { id }, options);
          break;
        case "leave":
          await rpc(store, "messaging/channels/leave", { membershipId: id }, options);
          break;
        case "revoke":
          await rpc(store, "messaging/connections/revoke", { connectionId: id }, options);
          break;
      }
    }),
};
