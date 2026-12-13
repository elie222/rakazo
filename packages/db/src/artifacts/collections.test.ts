import { expect, it, vi } from "vitest";
import type { PrismaClient } from "../generated/prisma/client.js";
import { type CollectionActor, updateCollection } from "./collections.js";

const actor: CollectionActor = { spaceId: "space-1", userId: "user-1" };

function fakePrisma(views: unknown) {
  const row = {
    id: "col-1",
    spaceId: "space-1",
    name: "Deals",
    icon: null,
    iconColor: null,
    createdByBotId: null,
    createdByUserId: "user-1",
    memberUserId: null,
    kind: null,
    fields: [
      { id: "title", name: "Title", type: "text", primary: true },
      { id: "stage", name: "Stage", type: "select", options: [{ id: "lead", label: "Lead" }] },
    ],
    views,
    archivedAt: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
  };
  const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    ...row,
    ...data,
    _count: { records: 0 },
  }));
  const prisma = {
    collection: { findFirst: vi.fn(async () => row), update },
  } as unknown as PrismaClient;
  return { prisma, update };
}

it("drops view references to fields that a field update removes", async () => {
  const { prisma, update } = fakePrisma([
    { id: "board", name: "Board", type: "board", groupByFieldId: "stage" },
    { id: "table", name: "Table", type: "table", visibleFieldIds: ["title", "stage"] },
  ]);
  const saved = await updateCollection(prisma, actor, {
    collectionId: "col-1",
    fields: [{ id: "title", name: "Title", type: "text", primary: true }],
  });
  expect(update.mock.calls[0]?.[0].data.views).toEqual([
    { id: "board", name: "Board", type: "board" },
    { id: "table", name: "Table", type: "table", visibleFieldIds: ["title"] },
  ]);
  expect(saved.views).toEqual([
    { id: "board", name: "Board", type: "board" },
    { id: "table", name: "Table", type: "table", visibleFieldIds: ["title"] },
  ]);
});

it("leaves views alone when only the name changes", async () => {
  const { prisma, update } = fakePrisma([{ id: "table", name: "Table", type: "table" }]);
  await updateCollection(prisma, actor, { collectionId: "col-1", name: "Pipeline" });
  expect(update.mock.calls[0]?.[0].data).toEqual({ name: "Pipeline" });
});
