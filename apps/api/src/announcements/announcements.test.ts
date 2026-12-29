import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router-test-support.js";

const member: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "member@rakazo.test",
  isDeploymentOwner: false,
};
const admin: Actor = {
  ...member,
  userId: "admin-1",
  email: "admin@rakazo.test",
};

const users = {
  "user-1": {
    email: "member@rakazo.test",
    emailVerified: true,
    serverAdmin: false,
    deactivatedAt: null,
    accountTeardownStarted: false,
  },
  "admin-1": {
    email: "admin@rakazo.test",
    emailVerified: true,
    serverAdmin: true,
    deactivatedAt: null,
    accountTeardownStarted: false,
  },
};

function announcement(overrides: Record<string, unknown> = {}) {
  return {
    id: "ann-1",
    title: "Maintenance",
    body: "Tonight at 22:00.",
    pinned: false,
    authorId: "admin-1",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
    updatedAt: new Date("2026-12-01T10:00:00.000Z"),
    author: { name: "Admin" },
    ...overrides,
  };
}

function harness() {
  const rows = [announcement()];
  const reads = new Map<string, Date>();
  const prisma = {
    space: { findUnique: async () => null },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        users[where.id as keyof typeof users] ?? null,
    },
    announcement: {
      findMany: async () => rows,
      findUnique: async ({ where }: { where: { id: string } }) =>
        rows.find((row) => row.id === where.id) ?? null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = announcement({
          id: "ann-2",
          title: data.title,
          body: data.body,
          pinned: data.pinned,
          authorId: data.authorId,
          createdAt: new Date("2026-12-02T10:00:00.000Z"),
          updatedAt: new Date("2026-12-02T10:00:00.000Z"),
        });
        rows.unshift(row);
        return row;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = rows.find((item) => item.id === where.id);
        if (!row) throw new Error("missing");
        Object.assign(row, data, { updatedAt: new Date("2026-12-03T10:00:00.000Z") });
        return row;
      },
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const index = rows.findIndex((row) => row.id === where.id);
        if (index === -1) return { count: 0 };
        rows.splice(index, 1);
        return { count: 1 };
      },
    },
    announcementRead: {
      findUnique: async ({ where }: { where: { userId: string } }) => {
        const lastReadAt = reads.get(where.userId);
        return lastReadAt ? { lastReadAt } : null;
      },
      upsert: async ({
        where,
        create,
      }: {
        where: { userId: string };
        create: { lastReadAt: Date };
      }) => {
        reads.set(where.userId, create.lastReadAt);
        return { userId: where.userId, lastReadAt: create.lastReadAt };
      },
    },
  };
  const publishSpaceChange = vi.fn(async () => {});
  const client = (actor: Actor) =>
    createRouterClient(
      createRouter({
        prisma,
        events: { publishSpaceChange },
        env: { adminEmails: [] },
      } as unknown as RouterDeps),
      { context: { actor } },
    );
  return { client, publishSpaceChange, rows };
}

describe("announcements", () => {
  it("lets a signed-in member list and mark the feed read", async () => {
    const { client } = harness();
    const feed = await client(member).announcements.list();
    expect(feed.canManage).toBe(false);
    expect(feed.items).toHaveLength(1);
    expect(feed.unreadCount).toBe(1);
    await expect(client(member).announcements.markRead()).resolves.toEqual({ ok: true });
    const after = await client(member).announcements.list();
    expect(after.unreadCount).toBe(0);
  });

  it("refuses create, edit, and delete from a member", async () => {
    const { client } = harness();
    await expect(
      client(member).announcements.create({ title: "Nope", body: "Members cannot post." }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      client(member).announcements.update({
        id: "ann-1",
        title: "Nope",
        body: "Members cannot edit.",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(client(member).announcements.remove({ id: "ann-1" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("lets a server admin publish, edit, and delete", async () => {
    const { client, publishSpaceChange } = harness();
    const created = await client(admin).announcements.create({
      title: "Release",
      body: "Version notes.",
      pinned: true,
    });
    expect(created.title).toBe("Release");
    expect(created.pinned).toBe(true);
    const updated = await client(admin).announcements.update({
      id: created.id,
      title: "Release notes",
      body: "Updated notes.",
      pinned: false,
    });
    expect(updated.title).toBe("Release notes");
    await expect(client(admin).announcements.remove({ id: created.id })).resolves.toEqual({
      ok: true,
    });
    expect(publishSpaceChange).toHaveBeenCalledWith("deployment:model", "announcements");
    const feed = await client(admin).announcements.list();
    expect(feed.canManage).toBe(true);
    expect(feed.items.map((item) => item.id)).toEqual(["ann-1"]);
  });
});
