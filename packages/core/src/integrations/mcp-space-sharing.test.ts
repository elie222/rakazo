import { describe, expect, it } from "vitest";
import type { ScopedMcpServer } from "./mcp-space-sharing.js";
import {
  canManageSpaceMcpSharing,
  mcpServerVisibleToMember,
  resolveMcpServerAccessForRun,
} from "./mcp-space-sharing.js";

describe("MCP space sharing helpers", () => {
  const personal: ScopedMcpServer = {
    id: "srv-personal",
    slug: "tickets",
    scope: "personal",
    spaceId: "space-1",
    ownerUserId: "alice",
    enabled: true,
  };
  const shared: ScopedMcpServer = {
    id: "srv-shared",
    slug: "tickets",
    scope: "space",
    spaceId: "space-1",
    ownerUserId: "owner",
    enabled: true,
    allowedBotIds: ["bot-1"],
    allowedTools: ["list_tickets"],
  };

  it("restricts space sharing management to owners and admins", () => {
    expect(canManageSpaceMcpSharing("owner")).toBe(true);
    expect(canManageSpaceMcpSharing("admin")).toBe(true);
    expect(canManageSpaceMcpSharing("member")).toBe(false);
  });

  it("enforces visibility boundaries for personal vs space-shared servers", () => {
    expect(mcpServerVisibleToMember(personal, { userId: "alice", spaceId: "space-1" })).toBe(true);
    expect(mcpServerVisibleToMember(personal, { userId: "bob", spaceId: "space-1" })).toBe(false);
    expect(mcpServerVisibleToMember(shared, { userId: "bob", spaceId: "space-1" })).toBe(true);
    expect(mcpServerVisibleToMember(shared, { userId: "bob", spaceId: "space-2" })).toBe(false);
  });

  it("prefers allowed space-shared servers with read-only access for members and falls back to personal", () => {
    expect(
      resolveMcpServerAccessForRun({
        servers: [personal, shared],
        slug: "tickets",
        spaceId: "space-1",
        botId: "bot-1",
        actorUserId: "alice",
        actorRole: "member",
      }),
    ).toEqual({
      server: shared,
      sharedWithSpace: true,
      connectionOwnerUserId: "owner",
      canEdit: false,
      allowedTools: ["list_tickets"],
    });

    expect(
      resolveMcpServerAccessForRun({
        servers: [personal, shared],
        slug: "tickets",
        spaceId: "space-1",
        botId: "bot-2",
        actorUserId: "alice",
        actorRole: "member",
      }),
    ).toEqual({
      server: personal,
      sharedWithSpace: false,
      connectionOwnerUserId: "alice",
      canEdit: true,
      allowedTools: null,
    });
  });
});
