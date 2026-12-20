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

type FakeBot = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  description: string;
  instructions: string;
  color: string;
  notifyOnFinish: boolean;
  access: string;
  members: Array<{ userId: string; role?: string }>;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  conversationMode: string;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  pinned: boolean;
  position: number;
  computer: { scope: string } | null;
};

function bot(
  id: string,
  spaceId: string,
  userId: string,
  overrides: Partial<FakeBot> = {},
): FakeBot {
  return {
    id,
    spaceId,
    userId,
    name: id,
    description: "",
    instructions: "",
    color: "#123456",
    notifyOnFinish: true,
    access: "space",
    members: [],
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    conversationMode: "shared",
    archivedAt: null,
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-01T00:00:00.000Z"),
    pinned: false,
    position: 0,
    computer: { scope: "team" },
    ...overrides,
  };
}

type SetupOptions = {
  memberOf?: string[];
  organizationRoles?: Record<string, string>;
  alreadyRemoved?: boolean;
  removeMembershipOnBotRead?: boolean;
  hiddenPersonalOrganization?: boolean;
  notLiveOrganizations?: string[];
};

const ORGANIZATIONS: Record<string, { name: string; defaultSpaceId: string }> = {
  "org-1": { name: "Acme", defaultSpaceId: "space-owner" },
  "org-paused": { name: "Paused Co", defaultSpaceId: "space-paused-only" },
  "org-2": { name: "Other Co", defaultSpaceId: "space-other" },
};

function setup(options: SetupOptions = {}) {
  const calls: Record<string, unknown> = {};
  const memberOf = [...(options.memberOf ?? MEMBER_OF)];
  const organizationRoles: Record<string, string> = {
    "org-1": "owner",
    "org-paused": "owner",
    ...options.organizationRoles,
  };
  let removeMembershipOnBotRead = Boolean(options.removeMembershipOnBotRead);
  const bots: Record<string, FakeBot[]> = {
    "space-owner": [
      bot("bot-own", "space-owner", "user-1", { position: 0 }),
      bot("bot-peer", "space-owner", "user-2", { position: 1 }),
    ],
    "space-member": [bot("bot-member", "space-member", "user-1")],
    "space-other": [bot("bot-other", "space-other", "user-1")],
  };
  const isBotVisible = (row: FakeBot, visibleWhere: unknown) => {
    if (!visibleWhere || typeof visibleWhere !== "object") return true;
    const where = visibleWhere as { OR?: Array<Record<string, unknown>> };
    if (!where.OR) return true;
    return where.OR.some((branch) => {
      if (Object.keys(branch).length === 0) return true;
      if (typeof branch.access === "string") return row.access === branch.access;
      if (typeof branch.userId === "string") return row.userId === branch.userId;
      const members = branch.members as { some?: { userId?: string } } | undefined;
      return Boolean(
        members?.some?.userId &&
          row.members.some((member) => member.userId === members.some!.userId),
      );
    });
  };
  const removeMembershipBeforeBotRead = () => {
    if (!removeMembershipOnBotRead) return;
    removeMembershipOnBotRead = false;
    memberOf.splice(0, memberOf.length);
  };

  const scoped = os.$context<{
    actor: Actor;
    publicApiAudit?: { keyId?: string; fields: string };
  }>();
  const router = scoped.router({
    organizations: {
      list: scoped.handler(({ context }) => {
        calls.organizationListActor = context.actor.spaceId;
        const organizations = [
          {
            id: "org-1",
            name: "Acme",
            role: "owner",
            defaultSpaceId: "space-owner",
            spaceIds: memberOf.filter((id) => SPACES[id]!.organizationId === "org-1"),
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
        ].filter(
          (organization) =>
            !(
              options.hiddenPersonalOrganization &&
              organization.id === "org-paused" &&
              context.actor.spaceId !== "space-paused-only"
            ),
        );
        return { activeOrganizationId: "org-1", organizations };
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
        const request = input as { name: string; organizationId?: string };
        calls.spaceCreateActor = context.actor.spaceId;
        calls.spaceCreateInput = request;
        return {
          id: "space-new",
          name: request.name,
          organizationId: request.organizationId ?? "org-1",
        };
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
      create: scoped.handler(({ context, input }) => {
        const request = input as { name: string };
        calls.botCreateActor = context.actor.spaceId;
        const created = bot("bot-new", context.actor.spaceId, CALLER.userId, {
          name: request.name,
        });
        const rows = bots[context.actor.spaceId];
        if (rows) rows.push(created);
        else bots[context.actor.spaceId] = [created];
        return created;
      }),
      update: scoped.handler(({ context, input }) => {
        const request = input as {
          botId: string;
          name?: string;
          description?: string;
          instructions?: string;
          notifyOnFinish?: boolean;
          color?: string;
        };
        calls.botUpdate = { spaceId: context.actor.spaceId, input: request };
        calls.botUpdateAudit = context.publicApiAudit;
        const row = bots[context.actor.spaceId]?.find((entry) => entry.id === request.botId);
        if (!row) throw new ClientError("NOT_FOUND", "No bot with that id");
        if (request.name !== undefined) row.name = request.name;
        if (request.description !== undefined) row.description = request.description;
        if (request.instructions !== undefined) row.instructions = request.instructions;
        if (request.notifyOnFinish !== undefined) row.notifyOnFinish = request.notifyOnFinish;
        if (request.color !== undefined) row.color = request.color;
        row.updatedAt = new Date("2026-12-02T00:00:00.000Z");
        return { ...row, updatedAt: "chat-recency-time" };
      }),
      remove: scoped.handler(({ context, input }) => {
        const request = input as { botId: string };
        calls.botRemove = { spaceId: context.actor.spaceId, botId: request.botId };
        if (options.alreadyRemoved) return { ok: true as const, alreadyRemoved: true };
        const rows = bots[context.actor.spaceId] ?? [];
        const index = rows.findIndex((entry) => entry.id === request.botId);
        if (index >= 0) rows.splice(index, 1);
        return { ok: true as const };
      }),
    },
  });

  const prisma = {
    spaceMember: {
      findMany: vi.fn(async ({ where }: { where?: { organizationId?: string } } = {}) => {
        const ids = where?.organizationId
          ? memberOf.filter(
              (spaceId) =>
                SPACES[spaceId]!.organizationId === where.organizationId &&
                !SPACES[spaceId]!.deletingAt,
            )
          : memberOf;
        return ids.map((spaceId) => ({
          spaceId,
          role: SPACES[spaceId]!.role,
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
            const spaceId = memberOf.find(
              (id) => SPACES[id]?.organizationId === where.organizationId,
            );
            return spaceId ? { spaceId } : null;
          }
          const spaceId = where.spaceId;
          if (!spaceId) return null;
          const space = SPACES[spaceId];
          if (!space) return null;
          const deleting = Boolean(space.deletingAt);
          if (deleting) {
            if (
              !select?.space &&
              !where.space &&
              (memberOf.includes(spaceId) || DELETING.includes(spaceId))
            )
              return { spaceId };
            return null;
          }
          if (!memberOf.includes(spaceId)) return null;
          if (select?.space) {
            return {
              role: space.role,
              organizationId: space.organizationId,
              space: {
                name: SPACE_NAMES[spaceId],
                isDefault: space.isDefault,
                pausedAt: space.paused ? new Date() : null,
              },
            };
          }
          return { spaceId };
        },
      ),
    },
    member: {
      findFirst: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { organizationId: string; organization?: unknown };
          select?: Record<string, unknown>;
        }) => {
          if (where.organization && options.notLiveOrganizations?.includes(where.organizationId))
            return null;
          const role = organizationRoles[where.organizationId];
          if (!role || role === "guest") return null;
          if (select && Object.hasOwn(select, "organization")) {
            const organization = ORGANIZATIONS[where.organizationId];
            return {
              role,
              organization: {
                id: where.organizationId,
                name: organization?.name ?? where.organizationId,
                spaces: organization ? [{ id: organization.defaultSpaceId }] : [],
              },
            };
          }
          return { role };
        },
      ),
    },
    space: {
      findMany: vi.fn(async ({ where }: { where: { organizationId: string } }) =>
        Object.entries(SPACES)
          .filter(
            ([spaceId, space]) =>
              space.organizationId === where.organizationId && memberOf.includes(spaceId),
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
      findFirst: vi.fn(
        async ({
          where,
          select,
        }: {
          where: {
            id: string;
            spaceId: string;
            archivedAt?: null;
            AND?: Array<Record<string, unknown>>;
          };
          select?: Record<string, unknown>;
        }) => {
          removeMembershipBeforeBotRead();
          if (!memberOf.includes(where.spaceId)) return null;
          const row = bots[where.spaceId]?.find((entry) => entry.id === where.id);
          if (!row) return null;
          if (where.archivedAt === null && row.archivedAt !== null) return null;
          const visibleWhere = where.AND?.[0];
          if (visibleWhere && !isBotVisible(row, visibleWhere)) return null;
          if (select && Object.hasOwn(select, "instructions")) return row;
          return { userId: row.userId, name: row.name };
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { spaceId: string; archivedAt?: null; AND?: Array<Record<string, unknown>> };
        }) => {
          removeMembershipBeforeBotRead();
          if (!memberOf.includes(where.spaceId)) return [];
          const visibleWhere = where.AND?.[0];
          return (bots[where.spaceId] ?? [])
            .filter((row) => (where.archivedAt === null ? row.archivedAt === null : true))
            .filter((row) => !visibleWhere || isBotVisible(row, visibleWhere));
        },
      ),
    },
    thread: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
    },
  } as unknown as PrismaClient;

  const access = createBotAccess({
    prisma,
    auth: { verifyApiKey: vi.fn() },
    router: router as unknown as BotAccessDeps["router"],
    jobs: { enqueue: vi.fn(), enqueueIn: vi.fn() },
    taskCallbackRootKey: "root",
  });
  return { access, calls, prisma };
}

function auditStore(rows: Array<Record<string, unknown>>) {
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

  it("lists organizations while every Space of the person is paused", async () => {
    const { access, calls } = setup({ memberOf: ["space-paused-only"] });
    await expect(access.listOrganizations(CALLER)).resolves.toHaveLength(2);
    expect(calls.organizationListActor).toBe("space-paused-only");
    await expect(access.createOrganization(CALLER, { name: "New Co" })).rejects.toMatchObject({
      code: "SPACE_PAUSED",
    });
  });

  it("hides an organization the person does not belong to", async () => {
    const { access } = setup();
    await expect(access.getOrganization(CALLER, "org-2")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("read explicit organization directly while it is hidden from the navigation list", async () => {
    const { access, calls } = setup({
      memberOf: ["space-owner", "space-paused-only"],
      hiddenPersonalOrganization: true,
    });
    await expect(access.getOrganization(CALLER, "org-paused")).resolves.toEqual({
      id: "org-paused",
      name: "Paused Co",
      role: "owner",
      defaultSpaceId: "space-paused-only",
    });
    expect(calls.organizationListActor).toBeUndefined();
    await expect(access.listSpaces(CALLER, "org-paused")).resolves.toEqual([
      {
        id: "space-paused-only",
        name: "Paused Only",
        organizationId: "org-paused",
        isDefault: true,
        canManage: true,
      },
    ]);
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

  it("retries an organization deletion while its default Space is being torn down", async () => {
    const { access } = setup({ notLiveOrganizations: ["org-1"] });
    await expect(
      access.renameOrganization(CALLER, "org-1", { name: "Renamed" }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    await expect(access.removeOrganization(CALLER, "org-1")).resolves.toEqual({ ok: true });
  });

  it("answers 403 for a member and 404 for an outsider when changing an organization", async () => {
    const member = setup({ organizationRoles: { "org-1": "member" } });
    await expect(
      member.access.renameOrganization(CALLER, "org-1", { name: "Renamed" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(member.access.removeOrganization(CALLER, "org-1")).rejects.toMatchObject({
      kind: "FORBIDDEN",
    });

    const outsider = setup();
    await expect(
      outsider.access.renameOrganization(CALLER, "org-2", { name: "Renamed" }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    await expect(outsider.access.removeOrganization(CALLER, "org-2")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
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
    expect(calls.spaceCreateInput).toEqual({ name: "New Space", organizationId: "org-1" });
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

  it("lists a Space's bots and marks the person's own without creating chats", async () => {
    const { access, prisma } = setup();
    await expect(access.listBotsInSpace(CALLER, "space-owner")).resolves.toEqual([
      expect.objectContaining({ id: "bot-own", createdByYou: true }),
      expect.objectContaining({ id: "bot-peer", createdByYou: false }),
    ]);
    expect(prisma.thread.findMany).not.toHaveBeenCalled();
    expect(prisma.thread.createMany).not.toHaveBeenCalled();
  });

  it("refuses bot reads in a paused Space", async () => {
    const { access } = setup();
    await expect(access.listBotsInSpace(CALLER, "space-paused")).rejects.toMatchObject({
      code: "SPACE_PAUSED",
    });
    await expect(access.getBot(CALLER, "space-paused", "bot-own")).rejects.toMatchObject({
      code: "SPACE_PAUSED",
    });
  });

  it("scopes management bot reads to live membership", async () => {
    const list = setup({ removeMembershipOnBotRead: true });
    await expect(list.access.listBotsInSpace(CALLER, "space-owner")).resolves.toEqual([]);

    const read = setup({ removeMembershipOnBotRead: true });
    await expect(read.access.getBot(CALLER, "space-owner", "bot-own")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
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
    const { access, calls, prisma } = setup();
    await expect(access.getBot(CALLER, "space-owner", "bot-peer")).resolves.toMatchObject({
      id: "bot-peer",
      createdByYou: false,
    });
    await expect(
      access.updateBot(CALLER, "space-owner", "bot-own", { name: "Renamed" }),
    ).resolves.toMatchObject({ id: "bot-own", name: "Renamed", createdByYou: true });
    expect(calls.botUpdate).toMatchObject({ spaceId: "space-owner" });
    expect(calls.botUpdateAudit).toEqual({ keyId: CALLER.keyId, fields: "name" });
    expect(prisma.thread.findMany).not.toHaveBeenCalled();
    expect(prisma.thread.createMany).not.toHaveBeenCalled();
    await expect(access.getBot(CALLER, "space-owner", "bot-other")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });

  it("returns persisted bot timestamps instead of chat recency", async () => {
    const { access } = setup();
    const before = await access.getBot(CALLER, "space-owner", "bot-own");
    expect(before.updatedAt).toBe("2026-12-01T00:00:00.000Z");

    const edited = await access.updateBot(CALLER, "space-owner", "bot-own", { name: "Renamed" });
    expect(edited.updatedAt).toBe("2026-12-02T00:00:00.000Z");
  });

  it("skips the delete audit when the bot was already removed", async () => {
    const rows: Array<Record<string, unknown>> = [];
    auditStore(rows);
    try {
      const { access } = setup({ alreadyRemoved: true });
      await expect(access.removeBot(CALLER, "space-owner", "bot-own")).resolves.toEqual({
        ok: true,
      });
      expect(rows).toEqual([]);
    } finally {
      installAuditEventStore(undefined);
    }
  });
});
