import { describe, expect, it } from "vitest";
import { IsolationError } from "../database/scope.js";
import {
  botAccessOf,
  botSpaceRoleOf,
  canEditBotRecord,
  canManageBotAccessRecord,
  visibleBotSql,
  visibleBotWhere,
} from "./bot-access.js";
import { assertCanChangeBot } from "./member-threads.js";

describe("bot-access pure helpers", () => {
  it("normalizes access and spaceRole defaults", () => {
    expect(botAccessOf({})).toBe("space");
    expect(botAccessOf({ access: "selected" })).toBe("selected");
    expect(botSpaceRoleOf({})).toBe("editor");
    expect(botSpaceRoleOf({ spaceRole: "user" })).toBe("user");
  });

  it("enforces the permission matrix including the private-mode invariant", () => {
    const sharedSpaceEditor = {
      userId: "owner",
      conversationMode: "shared",
      access: "space",
      spaceRole: "editor",
    };
    const sharedSpaceUser = { ...sharedSpaceEditor, spaceRole: "user" };
    const privateSpaceEditor = { ...sharedSpaceEditor, conversationMode: "private" };
    const selectedShared = {
      userId: "owner",
      conversationMode: "shared",
      access: "selected",
      spaceRole: "editor",
    };

    // Bot owner and Space owner always have full edit and manage-access rights.
    expect(canEditBotRecord(sharedSpaceUser, "owner", false)).toBe(true);
    expect(canManageBotAccessRecord(sharedSpaceUser, "owner", false)).toBe(true);
    expect(canEditBotRecord(sharedSpaceUser, "space-owner", true)).toBe(true);
    expect(canManageBotAccessRecord(sharedSpaceUser, "space-owner", true)).toBe(true);

    // Space-wide role controls regular members on shared bots.
    expect(canEditBotRecord(sharedSpaceEditor, "bob", false)).toBe(true);
    expect(canEditBotRecord(sharedSpaceUser, "bob", false)).toBe(false);
    expect(canManageBotAccessRecord(sharedSpaceEditor, "bob", false)).toBe(false);

    // Private-mode invariant: even with spaceRole = "editor", non-owners cannot edit settings.
    expect(canEditBotRecord(privateSpaceEditor, "bob", false)).toBe(false);
    expect(canEditBotRecord(privateSpaceEditor, "owner", false)).toBe(true);
    expect(canEditBotRecord(privateSpaceEditor, "space-owner", true)).toBe(true);

    // Selected bots check the explicit bot_members role.
    expect(canEditBotRecord(selectedShared, "bob", false, "editor")).toBe(true);
    expect(canEditBotRecord(selectedShared, "bob", false, "user")).toBe(false);
    expect(canEditBotRecord(selectedShared, "bob", false, null)).toBe(false);
  });

  it("builds visibleBotWhere and visibleBotSql for owners vs members", () => {
    expect(visibleBotWhere("alice", true)).toEqual({});
    expect(visibleBotWhere("bob", false)).toEqual({
      OR: [{ access: "space" }, { userId: "bob" }, { members: { some: { userId: "bob" } } }],
    });
    expect(visibleBotSql("alice", true, "b").strings.join("")).toBe("TRUE");
    const memberSql = visibleBotSql("bob", false, "b");
    expect(memberSql.strings.join("?")).toContain(`"bot_members"`);
    expect(memberSql.values).toEqual(["bob", "bob"]);
  });
});

describe("assertCanChangeBot in a member's private chat", () => {
  const actor = { spaceId: "space-1", userId: "bob" };
  const bot = {
    id: "bot-1",
    userId: "owner",
    conversationMode: "private",
    access: "selected",
    spaceRole: "editor",
  };
  const db = (botMemberRole: string | null) =>
    ({
      spaceMember: { findUnique: async () => ({ role: "member" }) },
      botMember: { findFirst: async () => (botMemberRole ? { role: botMemberRole } : null) },
    }) as unknown as Parameters<typeof assertCanChangeBot>[0];

  it("lets a selected person schedule in their own chat, where no edit role is offered", async () => {
    await expect(
      assertCanChangeBot(db("user"), actor, bot, { ignorePrivateMode: true }),
    ).resolves.toBeUndefined();
    await expect(assertCanChangeBot(db("user"), actor, bot)).rejects.toThrow(
      "Only this bot's creator or a Space owner",
    );
    await expect(
      assertCanChangeBot(db(null), actor, bot, { ignorePrivateMode: true }),
    ).rejects.toBeInstanceOf(IsolationError);
  });
});
