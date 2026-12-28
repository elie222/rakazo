import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { IsolationError } from "../database/scope.js";
import { createExternalConversationRepos } from "./external-conversations.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "owner@example.com",
  isDeploymentOwner: true,
};

function sqlText(query: unknown): string {
  if (!query || typeof query !== "object" || !("strings" in query)) return "";
  const strings = Reflect.get(query, "strings");
  return Array.isArray(strings) ? strings.join("") : "";
}

describe("createExternalConversationRepos", () => {
  it("lists conversations for the actor's spaces", async () => {
    const findMany = vi.fn(async () => [
      {
        id: "ext-1",
        spaceId: "space-1",
        botId: "bot-1",
        provider: "slack",
        displayName: "launch",
        participantNames: ["Ada"],
        teamChatAmbientEnabled: true,
        teamChatRules: "Ping on dates",
        automatedSenderPolicies: {},
        updatedAt: new Date("2026-09-01T00:00:00.000Z"),
        thread: {
          id: "thread-1",
          reads: [{ unread: true }],
        },
      },
    ]);
    const queryRaw = vi.fn(async (query: unknown) => {
      const text = sqlText(query);
      if (text.includes("external_messages")) {
        return [{ externalConversationId: "ext-1", senderId: "B1", senderName: "Pager" }];
      }
      return [
        {
          id: "message-1",
          threadId: "thread-1",
          seq: 3,
          role: "user",
          blocks: [{ kind: "text", text: "Latest" }],
          botId: null,
          replyToMessageId: null,
          replyQuote: null,
          runId: null,
          clientNonce: null,
          createdAt: new Date("2026-09-01T00:00:00.000Z"),
        },
      ];
    });
    const repos = createExternalConversationRepos({
      externalConversation: { findMany },
      $queryRaw: queryRaw,
    } as never);

    await expect(repos.listForSpaces(["space-1"], "user-1")).resolves.toEqual([
      expect.objectContaining({
        id: "ext-1",
        threadId: "thread-1",
        preview: "Latest",
        unread: true,
        automatedSenders: [{ id: "B1", name: "Pager" }],
      }),
    ]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [expect.objectContaining({ spaceId: { in: ["space-1"] } })],
        }),
      }),
    );
  });

  it("returns no rows for an empty space list", async () => {
    const queryRaw = vi.fn();
    const repos = createExternalConversationRepos({
      externalConversation: { findMany: vi.fn() },
      $queryRaw: queryRaw,
    } as never);
    await expect(repos.listForSpaces([], "user-1")).resolves.toEqual([]);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("updates policy only inside the actor boundary", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const repos = createExternalConversationRepos({
      externalConversation: { updateMany },
    } as never);
    const policy = {
      teamChatAmbientEnabled: false,
      teamChatRules: null,
      teamChatAccess: "channel" as const,
      automatedSenderPolicies: {},
    };
    await expect(repos.updatePolicy(actor, "ext-1", policy)).resolves.toEqual(policy);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "ext-1", spaceId: "space-1", userId: "user-1" },
      data: policy,
    });
  });

  it("rejects a changed policy using the previous policy in the atomic update", async () => {
    const owner = { id: "ext-1", spaceId: actor.spaceId, userId: actor.userId };
    const previousPolicy = {
      teamChatAmbientEnabled: null,
      teamChatRules: "Reply after lunch.",
      teamChatAccess: "channel" as const,
      automatedSenderPolicies: {},
    };
    const policy = { ...previousPolicy, teamChatRules: "Reply before lunch." };
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const findFirst = vi.fn(async () => ({ id: owner.id }));
    const repos = createExternalConversationRepos({
      externalConversation: { updateMany, findFirst },
    } as never);
    await expect(repos.updatePolicy(actor, owner.id, policy, previousPolicy)).rejects.toMatchObject(
      {
        kind: "CONFLICT",
      },
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: { ...owner, ...previousPolicy, automatedSenderPolicies: { equals: {} } },
      data: policy,
    });
    expect(findFirst).toHaveBeenCalledWith({ where: owner, select: { id: true } });
  });

  it("throws IsolationError when the policy row is missing", async () => {
    const repos = createExternalConversationRepos({
      externalConversation: { updateMany: vi.fn(async () => ({ count: 0 })) },
    } as never);
    await expect(
      repos.updatePolicy(actor, "missing", {
        teamChatAmbientEnabled: null,
        teamChatRules: null,
        teamChatAccess: "channel",
        automatedSenderPolicies: {},
      }),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("moves only a channel from the member's own workspace to one of their bots", async () => {
    const policy = {
      teamChatAmbientEnabled: null,
      teamChatRules: null,
      teamChatAccess: "channel" as const,
      automatedSenderPolicies: {},
    };
    const bots = [{ id: "bot-2", name: "Scout" }];
    const room = { provider: "slack", workspaceId: "T1", externalKey: "inst-1:C1" };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = (externalKey: string) => ({
      externalConversation: {
        findFirst: vi.fn(async () => ({ ...room, externalKey })),
        updateMany,
      },
      messagingInstallation: { findFirst: vi.fn(async () => ({ id: "inst-1" })) },
      bot: { findMany: vi.fn(async () => bots) },
    });
    const own = createExternalConversationRepos(prisma("inst-1:C1") as never);
    await expect(own.botChoices(actor, "ext-1")).resolves.toEqual(bots);
    await own.updatePolicy(actor, "ext-1", policy, undefined, "bot-2");
    expect(updateMany).toHaveBeenLastCalledWith({
      where: { id: "ext-1", spaceId: "space-1", userId: "user-1" },
      data: { ...policy, botId: "bot-2" },
    });
    await expect(
      own.updatePolicy(actor, "ext-1", policy, undefined, "bot-9"),
    ).rejects.toBeInstanceOf(IsolationError);

    // A channel reached through a deployment-wide bot is not under the member's workspace.
    const shared = createExternalConversationRepos(prisma("C1") as never);
    await expect(shared.botChoices(actor, "ext-1")).resolves.toEqual([]);
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it("gives a conversation's thread only to the member who linked it", async () => {
    const findFirst = vi.fn(async () => null);
    const repos = createExternalConversationRepos({
      externalConversation: { findFirst },
    } as never);
    await expect(repos.ownThread(actor, "ext-1")).rejects.toBeInstanceOf(IsolationError);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "ext-1", spaceId: "space-1", userId: "user-1" } }),
    );
  });
});
