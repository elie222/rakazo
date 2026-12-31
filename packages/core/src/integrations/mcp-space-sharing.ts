export type McpServerScope = "personal" | "space";

export type SpaceMemberRole = "owner" | "admin" | "member";

export type ScopedMcpServer = {
  id: string;
  slug: string;
  scope: McpServerScope;
  spaceId: string;
  ownerUserId: string;
  enabled: boolean;
  allowedBotIds?: readonly string[] | null;
  allowedTools?: readonly string[] | null;
};

export type ResolvedMcpServerAccess = {
  server: ScopedMcpServer;
  sharedWithSpace: boolean;
  connectionOwnerUserId: string;
  canEdit: boolean;
  allowedTools: readonly string[] | null;
};

/** Only space owners and admins can share, edit, or rotate a space-scoped MCP server. */
export function canManageSpaceMcpSharing(role: SpaceMemberRole): boolean {
  return role === "owner" || role === "admin";
}

/** Whether a member can see an MCP server in the given space. */
export function mcpServerVisibleToMember(
  server: ScopedMcpServer,
  member: { userId: string; spaceId: string },
): boolean {
  if (server.spaceId !== member.spaceId) return false;
  if (server.scope === "space") return true;
  return server.ownerUserId === member.userId;
}

/**
 * Resolve which MCP server connection a bot run should use inside a space.
 * Space-shared connections take precedence over personal copies when enabled and permitted
 * for the bot; otherwise falls back to the acting member's personal connection.
 */
export function resolveMcpServerAccessForRun(input: {
  servers: readonly ScopedMcpServer[];
  slug: string;
  spaceId: string;
  botId: string;
  actorUserId: string;
  actorRole: SpaceMemberRole;
}): ResolvedMcpServerAccess | null {
  const candidates = input.servers.filter(
    (server) =>
      server.enabled &&
      server.slug === input.slug &&
      server.spaceId === input.spaceId &&
      (!server.allowedBotIds || server.allowedBotIds.includes(input.botId)),
  );
  const shared = candidates.find((server) => server.scope === "space");
  if (shared) {
    return {
      server: shared,
      sharedWithSpace: true,
      connectionOwnerUserId: shared.ownerUserId,
      canEdit: canManageSpaceMcpSharing(input.actorRole),
      allowedTools: shared.allowedTools ?? null,
    };
  }
  const personal = candidates.find(
    (server) => server.scope === "personal" && server.ownerUserId === input.actorUserId,
  );
  if (!personal) return null;
  return {
    server: personal,
    sharedWithSpace: false,
    connectionOwnerUserId: personal.ownerUserId,
    canEdit: true,
    allowedTools: personal.allowedTools ?? null,
  };
}
