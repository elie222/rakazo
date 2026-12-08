import { os } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { installAuditEventStore } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { BotAccessDeps } from "./bot-access.js";
import { createBotAccess } from "./bot-access.js";

const CALLER = { userId: "user-1", email: "user@rakazo.test", keyId: "key-1" };
const MEMBER_OF = ["space-owner", "space-member", "space-paused", "space-paused-only"];
const DELETING = ["space-deleting"];

const SPACES: Record<
  string,
  {
    organizationId: string;
    role: "owner" | "member";
    isDefault: boolean;
    paused: boolean;
    deletingAt?: Date;
  }
> = {
  "space-owner": { organizationId: "org-1", role: "owner", isDefault: true, paused: false },
  "space-member": { organizationId: "org-1", role: "member", isDefault: false, paused: false },
  "space-paused": { organizationId: "org-1", role: "owner", isDefault: false, paused: true },
  "space-other": { organizationId: "org-2", role: "owner", isDefault: true, paused: false },
  "space-paused-only": {
    organizationId: "org-paused",
    role: "owner",
    isDefault: true,
    paused: true,
  },
  "space-deleting": {
    organizationId: "org-1",
    role: "owner",
    isDefault: false,
    paused: false,
    deletingAt: new Date(),
  },
};
const SPACE_NAMES: Record<string, string> = {
  "space-owner": "Owner Space",
  "space-member": "Member Space",
  "space-paused": "Paused Space",
  "space-other": "Other Space",
  "space-paused-only": "Paused Only",
  "space-deleting": "Deleting Space",
};

const BOT_CREATOR: Record<string, string> = {
  "bot-own": "user-1",
  "bot-peer": "user-2",
  "bot-other": "user-1",
};

type FakeBot = { id: string; spaceId: string };

function bot(id: string, spaceId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    spaceId,
    name: id,
    description: "",
    instructions: "",
    color: "#123456",
    notifyOnFinish: true,
    computerMode: "team",
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    conversationMode: "shared",
    archivedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setup() {
  const calls: Record<string, unknown> = {};
  const bots: Record<string, FakeBot[]> = {
    "space-owner": [bot("bot-own", "space-owner"), bot("bot-peer", "space-owner")],
    "space-member": [bot("bot-member", "space-member")],
    "space-other": [bot("bot-other", "space-other")],
  };

  const scoped = os.$context<{ actor: Actor }>();
  const router = scoped.router({
    organizations: {
      list: scoped.handler(({ context }) => {
        calls.organizationListActor = context.actor.spaceId;
        return {
          activeOrganizationId: "org-1",
          organizations: [
            {
              id: "org-1",
              name: "Acme",
              role: "owner",
              defaultSpaceId: "space-owner",
              spaceIds: MEMBER_OF.filter((id) => SPACES[id]!.organizationId === "org-1"),
              memberCount: 2,
              canManage: true,
            },
            {
              id: "org-paused",
              name: "Paused Co",
              role: "owner",
              defaultSpaceId: "space-paused-only",
              spaceIds: ["space-paused-only"],
              memberCount: 1,
              canManage: true,
            },
          ],
        };
      }),
      create: scoped.handler(({ context, input }) => {
        const request = input as { name: string };
        calls.organizationCreateActor = context.actor.spaceId;
        return { id: "org-new", name: request.name, defaultSpaceId: "space-owner" };
      }),
      rename: scoped.handler(({ input }) => {
        const request = input as { organizationId: string; name: string };
        return { id: request.organizationId, name: request.name };
      }),
      remove: scoped.handler(() => ({ ok: true, activeSpaceId: "space-owner" })),
    },
    spaces: {
      create: scoped.handler(({ context, input }) => {
        const request = input as { name: string };
        calls.spaceCreateActor = context.actor.spaceId;
        return { id: "space-new", name: request.name };
      }),
      rename: scoped.handler(({ context, input }) => {
        const request = input as { spaceId: string; name: string };
        calls.spaceRenameActor = context.actor.spaceId;
        if (context.actor.spaceId !== "space-owner")
          throw new ClientError("FORBIDDEN", "Only the Space's owner can rename it");
        return { id: request.spaceId, name: request.name };
      }),
      remove: scoped.handler(({ context, input }) => {
        const request = input as { spaceId: string };
        calls.spaceRemoveActor = context.actor.spaceId;
        if (!["space-owner", "space-deleting"].includes(context.actor.spaceId))
          throw new ClientError("FORBIDDEN", "Only the Space's owner can delete it");
        return { ok: true, activeSpaceId: "space-owner", deletedSpaceId: request.spaceId };
      }),
    },
    bots: {
      list: scoped.handler(({ context }) => bots[context.actor.spaceId] ?? []),
      get: scoped.handler(({ context, input }) => {
        const request = input as { botId: string };
        const found = bots[context.actor.spaceId]?.find((row) => row.id === request.botId);
        if (!found) throw new ClientError("NOT_FOUND", "No bot with that id");
        return found;
      }),
      create: scoped.handler(({ context, input }) => {
        const request = input as { name: string };
        calls.botCreateActor = context.actor.spaceId;
        return bot("bot-new", context.actor.spaceId, { name: request.name });
      }),
      update: scoped.handler(({ context, input }) => {
        const request = input as { botId: string; name?: string };
        calls.botUpdate = { spaceId: context.actor.spaceId, input: request };
        return bot(request.botId, context.actor.spaceId, {
          name: request.name ?? "bot",
        });
      }),
      remove: scoped.handler(({ context, input }) => {
        const request = input as { botId: string };
        calls.botRemove = { spaceId: context.actor.spaceId, botId: request.botId };
        return { ok: true };
      }),
    },
  });

  const prisma = {
    spaceMember: {
      findMany: vi.fn(async ({ where }: { where?: { organizationId?: string } } = {}) => {
        const ids = where?.organizationId
          ? MEMBER_OF.filter(
              (spaceId) =>
                SPACES[spaceId]!.organizationId === where.organizationId &&
                !SPACES[spaceId]!.deletingAt,
            )
          : MEMBER_OF;
        return ids.map((spaceId) => ({
          spaceId,
          space: {
            name: SPACE_NAMES[spaceId],
            pausedAt: SPACES[spaceId]!.paused ? new Date() : null,
          },
        }));
      }),
      findFirst: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { spaceId?: string; userId?: string; organizationId?: string; space?: unknown };
          select?: Record<string, unknown>;
        }) => {
          if (where.organizationId) {
            const spaceId = MEMBER_OF.find(
              (id) => SPACES[id]!.organizationId === where.organizationId,
            );
            return spaceId ? { spaceId } : null;
          }
          if (!where.spaceId) return null;
          const deleting = Boolean(SPACES[where.spaceId]?.deletingAt);
          if (select?.space) {
            if (deleting || !MEMBER_OF.includes(where.spaceId)) return null;
            const space = SPACES[where.spaceId]!;
            return {
              role: space.role,
              organizationId: space.organizationId,
              space: { name: SPACE_NAMES[where.spaceId], isDefault: space.isDefault },
            };
          }
          if (where.space) {
            if (deleting || !MEMBER_OF.includes(where.spaceId)) return null;
            return { spaceId: where.spaceId };
          }
          if (!MEMBER_OF.includes(where.spaceId) && !DELETING.includes(where.spaceId)) return null;
          return { spaceId: where.spaceId };
        },
      ),
    },
    space: {
      findMany: vi.fn(async ({ where }: { where: { organizationId: string } }) =>
        Object.entries(SPACES)
          .filter(
            ([spaceId, space]) =>
              space.organizationId === where.organizationId && MEMBER_OF.includes(spaceId),
          )
          .map(([spaceId, space]) => ({
            id: spaceId,
            name: SPACE_NAMES[spaceId],
            isDefault: space.isDefault,
            memberships: [{ role: space.role }],
          })),
      ),
    },
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; spaceId: string } }) => {
        if (!MEMBER_OF.includes(where.spaceId)) return null;
        if (!bots[where.spaceId]?.some((row) => row.id === where.id)) return null;
        return { userId: BOT_CREATOR[where.id] };
      }),
      findMany: vi.fn(async ({ where }: { where: { spaceId: string; userId: string } }) =>
        (bots[where.spaceId] ?? [])
          .filter((row) => BOT_CREATOR[row.id] === where.userId)
          .map((row) => ({ id: row.id })),
      ),
    },
  } as unknown as PrismaClient;

  const access = createBotAccess({
    prisma,
    auth: { verifyApiKey: vi.fn() },
    router: router as unknown as BotAccessDeps["router"],
    jobs: { enqueue: vi.fn(), enqueueIn: vi.fn() },
    taskCallbackRootKey: "root",
  });
  return { access, calls };
}

describe("API key management", () => {
  it("lists organizations as the person's first usable Space", async () => {
    const { access, calls } = setup();
    await expect(access.listOrganizations(CALLER)).resolves.toEqual([
      { id: "org-1", name: "Acme", role: "owner", defaultSpaceId: "space-owner" },
      { id: "org-paused", name: "Paused Co", role: "owner", defaultSpaceId: "space-paused-only" },
    ]);
    expect(calls.organizationListActor).toBe("space-owner");
  });

  it("hides an organization the person does not belong to", async () => {
    const { access } = setup();
    await expect(access.getOrganization(CALLER, "org-2")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("creates an organization for its creator as owner", async () => {
    const { access, calls } = setup();
    await expect(access.createOrganization(CALLER, { name: "New Co" })).resolves.toEqual({
      id: "org-new",
      name: "New Co",
      role: "owner",
      defaultSpaceId: "space-owner",
    });
    expect(calls.organizationCreateActor).toBe("space-owner");
  });

  it("renames and removes an organization through the app's procedures", async () => {
    const { access } = setup();
    await expect(access.renameOrganization(CALLER, "org-1", { name: "Renamed" })).resolves.toEqual({
      id: "org-1",
      name: "Renamed",
    });
    await expect(access.removeOrganization(CALLER, "org-1")).resolves.toEqual({ ok: true });
  });

  it("lists only the organizations' Spaces the person belongs to, with their role", async () => {
    const { access } = setup();
    await expect(access.listSpaces(CALLER, "org-1")).resolves.toEqual([
      {
        id: "space-owner",
        name: "Owner Space",
        organizationId: "org-1",
        isDefault: true,
        canManage: true,
      },
      {
        id: "space-member",
        name: "Member Space",
        organizationId: "org-1",
        isDefault: false,
        canManage: false,
      },
      {
        id: "space-paused",
        name: "Paused Space",
        organizationId: "org-1",
        isDefault: false,
        canManage: true,
      },
    ]);
  });

  it("reads a Space the person belongs to and hides another", async () => {
    const { access } = setup();
    await expect(access.getSpace(CALLER, "space-member")).resolves.toMatchObject({
      organizationId: "org-1",
      canManage: false,
    });
    await expect(access.getSpace(CALLER, "space-other")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("creates a Space from a Space in the organization", async () => {
    const { access, calls } = setup();
    await expect(access.createSpace(CALLER, "org-1", { name: "New Space" })).resolves.toEqual({
      id: "space-new",
      name: "New Space",
      organizationId: "org-1",
      isDefault: false,
      canManage: true,
    });
    expect(calls.spaceCreateActor).toBe("space-owner");
  });

  it("refuses to create a Space when all its Spaces are paused", async () => {
    const { access } = setup();
    await expect(
      access.createSpace(CALLER, "org-paused", { name: "New Space" }),
    ).rejects.toMatchObject({ code: "SPACE_PAUSED" });
  });

  it("renames a Space as its owner and keeps the app's refusal for a member", async () => {
    const { access, calls } = setup();
    await expect(access.renameSpace(CALLER, "space-owner", { name: "Renamed" })).resolves.toEqual({
      id: "space-owner",
      name: "Renamed",
    });
    expect(calls.spaceRenameActor).toBe("space-owner");
    await expect(
      access.renameSpace(CALLER, "space-member", { name: "Renamed" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("deletes a Space as its owner and keeps the app's refusal for a member", async () => {
    const { access } = setup();
    await expect(access.removeSpace(CALLER, "space-owner")).resolves.toEqual({ ok: true });
    await expect(access.removeSpace(CALLER, "space-member")).rejects.toMatchObject({
      status: 403,
    });
  });

  it("retries a claimed Space delete for its owner", async () => {
    const { access, calls } = setup();
    await expect(access.removeSpace(CALLER, "space-deleting")).resolves.toEqual({ ok: true });
    expect(calls.spaceRemoveActor).toBe("space-deleting");
  });

  it("lists a Space's bots and marks the person's own", async () => {
    const { access } = setup();
    await expect(access.listBotsInSpace(CALLER, "space-owner")).resolves.toEqual([
      expect.objectContaining({ id: "bot-own", createdByYou: true }),
      expect.objectContaining({ id: "bot-peer", createdByYou: false }),
    ]);
  });

  it("creates a bot in the Space as the person", async () => {
    const { access, calls } = setup();
    await expect(
      access.createBot(CALLER, "space-owner", {
        name: "New bot",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      }),
    ).resolves.toMatchObject({ id: "bot-new", spaceId: "space-owner", createdByYou: true });
    expect(calls.botCreateActor).toBe("space-owner");
  });

  it("reads and updates a bot only through its Space", async () => {
    const { access, calls } = setup();
    await expect(access.getBot(CALLER, "space-owner", "bot-peer")).resolves.toMatchObject({
      id: "bot-peer",
      createdByYou: false,
    });
    await expect(
      access.updateBot(CALLER, "space-owner", "bot-own", { name: "Renamed" }),
    ).resolves.toMatchObject({ id: "bot-own", name: "Renamed", createdByYou: true });
    expect(calls.botUpdate).toMatchObject({ spaceId: "space-owner" });
    await expect(access.getBot(CALLER, "space-owner", "bot-other")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("records bot edits on the audit log", async () => {
    const rows: Array<Record<string, unknown>> = [];
    installAuditEventStore({
      auditEvent: {
        createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
          rows.push(...data);
        }),
      },
      space: {
        findUnique: vi.fn(async () => ({ organizationId: "org-1", name: "Owner Space" })),
      },
      user: { findUnique: vi.fn(async () => ({ email: CALLER.email })) },
      member: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => ({ role: "member" })),
      },
    } as never);
    try {
      const { access } = setup();
      await access.updateBot(CALLER, "space-owner", "bot-own", { name: "Renamed" });
      expect(rows).toMatchObject([
        {
          action: "bot.updated",
          spaceId: "space-owner",
          targetType: "bot",
          targetId: "bot-own",
          actorId: CALLER.userId,
          metadata: expect.objectContaining({ via: "api_key", key_id: CALLER.keyId }),
        },
      ]);
    } finally {
      installAuditEventStore(undefined);
    }
  });
});
