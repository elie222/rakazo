import { randomUUID } from "node:crypto";
import type { CollectionRecordCursor } from "@rakazo/contracts";
import { ListCollectionRecordsInput } from "@rakazo/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { provisionMessagingIdentity } from "../messaging/messaging.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import {
  createWorkspaceCalendarEntry,
  listWorkspaceCalendarRange,
} from "./calendar.js";
import { type CollectionSummaryInput, summarizeCollection } from "./collection-reads.js";
import {
  archiveCollectionRecord,
  createCollection,
  listCollectionRecordRelations,
  listCollectionRecords,
  listCollections,
  pageCollectionRecords,
  saveCollectionRecord,
  updateCollection,
} from "./collections.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("collections & calendar (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let owner: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let outsider: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    owner = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `collections-owner-${randomUUID()}`,
      }),
    );
    outsider = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `collections-outsider-${randomUUID()}`,
      }),
    );
  });

  afterEach(async () => {
    for (const id of [owner, outsider]) {
      await system.messagingIdentity.deleteMany({ where: { userId: id.userId } });
      await system.meetingCalendarConnection.deleteMany({ where: { userId: id.userId } });
      await system.organization.deleteMany({ where: { id: id.spaceId } });
      await system.user.deleteMany({ where: { id: id.userId } });
    }
  });

  it("accepts only one field edit based on the same list version", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const list = await runAsTenant(actor, () =>
      createCollection(prisma, actor, {
        name: "Projects",
        fields: [{ id: "title", name: "Title", type: "text", primary: true }],
      }),
    );
    const edit = (name: string) =>
      runAsTenant(actor, () =>
        updateCollection(prisma, actor, {
          collectionId: list.id,
          expectedUpdatedAt: list.updatedAt,
          fields: [{ id: "title", name, type: "text", primary: true }],
        }),
      );
    const results = await Promise.allSettled([edit("Project"), edit("Task")]);
    const wins = results.filter((result) => result.status === "fulfilled");
    expect(wins).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      code: "CONFLICT",
    });
    const renamed = await runAsTenant(actor, () =>
      updateCollection(prisma, actor, { collectionId: list.id, name: "Work" }),
    );
    expect(renamed.fields).toEqual(wins[0]?.value.fields);
  });

  it("enforces RLS across all 5 tables and isolates tenants", async () => {
    const ownerActor = { spaceId: owner.spaceId, userId: owner.userId };
    const outsiderActor = { spaceId: outsider.spaceId, userId: outsider.userId };

    const col = await runAsTenant(ownerActor, () =>
      createCollection(prisma, ownerActor, {
        name: "Contacts",
        fields: [{ id: "title", name: "Name", type: "text", primary: true }],
      }),
    );
    const rec = await runAsTenant(ownerActor, () =>
      saveCollectionRecord(prisma, ownerActor, {
        collectionId: col.id,
        values: { title: "Ada Lovelace" },
        keys: [{ kind: "email", value: "Ada@Example.com" }],
      }),
    );
    await runAsTenant(ownerActor, () =>
      prisma.collectionRecordActivity.create({
        data: {
          spaceId: owner.spaceId,
          recordId: rec.id,
          kind: "email",
          sourceId: "msg-1",
          occurredAt: new Date("2026-06-01T10:00:00Z"),
        },
      }),
    );

    expect(await runAsTenant(outsiderActor, () => listCollections(prisma, outsiderActor))).toEqual(
      [],
    );
    expect(
      await runAsTenant(outsiderActor, () => prisma.collectionRecord.findMany()),
    ).toEqual([]);
    expect(
      await runAsTenant(outsiderActor, () => prisma.collectionRecordKey.findMany()),
    ).toEqual([]);
    expect(
      await runAsTenant(outsiderActor, () => prisma.collectionRecordRelation.findMany()),
    ).toEqual([]);
    expect(
      await runAsTenant(outsiderActor, () => prisma.collectionRecordActivity.findMany()),
    ).toEqual([]);
  });

  it("enforces partial unique index on Collection(spaceId, kind, memberUserId)", async () => {
    const ownerActor = { spaceId: owner.spaceId, userId: owner.userId };
    await runAsTenant(ownerActor, () =>
      createCollection(prisma, ownerActor, {
        name: "Calendar",
        kind: "calendar",
        fields: [{ id: "title", name: "Title", type: "text", primary: true }],
      }),
    );
    await expect(
      runAsTenant(ownerActor, () =>
        createCollection(prisma, ownerActor, {
          name: "Duplicate Calendar",
          kind: "calendar",
          fields: [{ id: "title", name: "Title", type: "text", primary: true }],
        }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it("enforces SidebarPin XOR CHECK constraint between pageId and collectionId", async () => {
    const ownerActor = { spaceId: owner.spaceId, userId: owner.userId };
    const col = await runAsTenant(ownerActor, () =>
      createCollection(prisma, ownerActor, {
        name: "Tasks",
        fields: [{ id: "title", name: "Title", type: "text", primary: true }],
      }),
    );
    const page = await system.page.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, title: "Home" },
      select: { id: true },
    });

    await expect(
      system.sidebarPin.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          pageId: null,
          collectionId: null,
          position: 1024,
        },
      }),
    ).rejects.toThrow();

    await expect(
      system.sidebarPin.create({
        data: {
          spaceId: owner.spaceId,
          userId: owner.userId,
          pageId: page.id,
          collectionId: col.id,
          position: 2048,
        },
      }),
    ).rejects.toThrow();
  });

  it("supports 1-to-many normalized keys, unarchive-on-save, and cascading relations", async () => {
    const ownerActor = { spaceId: owner.spaceId, userId: owner.userId };
    const people = await runAsTenant(ownerActor, () =>
      createCollection(prisma, ownerActor, {
        name: "People",
        fields: [
          { id: "name", name: "Name", type: "text", primary: true },
          { id: "org", name: "Org", type: "relation" },
        ],
      }),
    );
    const orgs = await runAsTenant(ownerActor, () =>
      createCollection(prisma, ownerActor, {
        name: "Orgs",
        fields: [{ id: "name", name: "Name", type: "text", primary: true }],
      }),
    );

    const org = await runAsTenant(ownerActor, () =>
      saveCollectionRecord(prisma, ownerActor, {
        collectionId: orgs.id,
        values: { name: "Acme" },
        keys: [{ kind: "domain", value: "https://www.Acme.com/about" }],
      }),
    );
    expect(org.keys).toEqual([{ kind: "domain", value: "acme.com" }]);

    const person = await runAsTenant(ownerActor, () =>
      saveCollectionRecord(prisma, ownerActor, {
        collectionId: people.id,
        values: { name: "Grace Hopper" },
        keys: [
          { kind: "email", value: "Grace@Acme.com" },
          { kind: "handle", value: "@GraceH" },
        ],
        relations: { org: [org.id] },
      }),
    );
    expect(person.keys).toHaveLength(2);

    const rels = await runAsTenant(ownerActor, () =>
      listCollectionRecordRelations(prisma, ownerActor, orgs.id, org.id),
    );
    expect(rels).toHaveLength(1);
    expect(rels[0]!.direction).toBe("incoming");
    expect(rels[0]!.recordId).toBe(person.id);

    await runAsTenant(ownerActor, () =>
      archiveCollectionRecord(prisma, ownerActor, people.id, person.id, true),
    );
    expect(
      await runAsTenant(ownerActor, () =>
        listCollectionRecords(prisma, ownerActor, { collectionId: people.id }),
      ),
    ).toEqual([]);

    // Saving by normalized key unarchives and updates the same record.
    const revived = await runAsTenant(ownerActor, () =>
      saveCollectionRecord(prisma, ownerActor, {
        collectionId: people.id,
        values: { name: "Admiral Grace Hopper" },
        keys: [{ kind: "email", value: "grace@acme.com" }],
      }),
    );
    expect(revived.id).toBe(person.id);
    expect(revived.archivedAt).toBeNull();
    expect(revived.values.name).toBe("Admiral Grace Hopper");

    const second = await runAsTenant(ownerActor, () =>
      saveCollectionRecord(prisma, ownerActor, {
        collectionId: people.id,
        values: { name: "Another contact" },
        relations: { org: [org.id] },
      }),
    );
    const page = (offset: number) =>
      runAsTenant(ownerActor, () =>
        listCollectionRecordRelations(prisma, ownerActor, orgs.id, org.id, { limit: 1, offset }),
      );
    const firstPage = await page(0);
    const secondPage = await page(1);
    expect(firstPage).toHaveLength(1);
    expect(secondPage).toHaveLength(1);
    expect([firstPage[0]!.recordId, secondPage[0]!.recordId].sort()).toEqual(
      [person.id, second.id].sort(),
    );
    expect(await page(2)).toEqual([]);
    await runAsTenant(ownerActor, () =>
      archiveCollectionRecord(prisma, ownerActor, people.id, firstPage[0]!.recordId, true),
    );
    expect(await page(0)).toEqual(secondPage);

    // Deleting the target record cascades the relation row.
    await system.collectionRecord.delete({ where: { id: org.id } });
    expect(
      await runAsTenant(ownerActor, () =>
        listCollectionRecordRelations(prisma, ownerActor, people.id, person.id),
      ),
    ).toEqual([]);
  });

  it("scopes a record lookup to its visible list, search and archive filters", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const other = { spaceId: outsider.spaceId, userId: outsider.userId };
    const createList = (name: string) =>
      runAsTenant(actor, () =>
        createCollection(prisma, actor, {
          name,
          fields: [{ id: "title", name: "Title", type: "text", primary: true }],
        }),
      );
    const { id: collectionId } = await createList("Tasks");
    const wrongList = await createList("Projects");
    const save = (title: string) =>
      runAsTenant(actor, () =>
        saveCollectionRecord(prisma, actor, { collectionId, values: { title } }),
      );
    const { id: recordId } = await save("Draft");
    await save("Publish");
    const input = ListCollectionRecordsInput.parse({ collectionId, recordId });
    const read = (filters: ListCollectionRecordsInput) =>
      runAsTenant(actor, () => listCollectionRecords(prisma, actor, filters));

    expect(await read(input)).toMatchObject([{ id: recordId }]);
    expect(await read({ ...input, query: "Publish" })).toEqual([]);
    expect(await read({ ...input, collectionId: wrongList.id })).toEqual([]);
    const { id: accentedId } = await save("Résumé".normalize("NFD"));
    expect(
      await read(ListCollectionRecordsInput.parse({ collectionId, query: "résumé" })),
    ).toMatchObject([{ id: accentedId }]);
    await expect(
      runAsTenant(other, () => listCollectionRecords(prisma, other, input)),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await runAsTenant(actor, () =>
      archiveCollectionRecord(prisma, actor, collectionId, recordId, true),
    );
    expect(await read(input)).toEqual([]);
    expect(await read({ ...input, includeArchived: true })).toMatchObject([
      { id: recordId, archivedAt: expect.any(String) },
    ]);
  });

  it("totals a whole list by group and period, past what one read holds", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const { id: collectionId } = await runAsTenant(actor, () =>
      createCollection(prisma, actor, {
        name: "Expenses",
        fields: [
          { id: "title", name: "What", type: "text", primary: true },
          { id: "amount", name: "Amount", type: "number" },
          { id: "date", name: "Date", type: "date" },
        ],
      }),
    );
    await system.collectionRecord.createMany({
      data: Array.from({ length: 700 }, (_, index) => ({
        spaceId: owner.spaceId,
        collectionId,
        values: {
          title: `Row ${index}`,
          amount: 0.1,
          date: index < 100 ? "2026-01-31" : "2026-02-01",
        },
      })),
    });
    const summary = (input: CollectionSummaryInput) =>
      runAsTenant(actor, () => summarizeCollection(prisma, actor, collectionId, input));
    expect(await summary({ numberField: "amount", groupBy: "date" })).toMatchObject({
      count: 700,
      sum: 70,
      groups: [
        { group: "2026-02", count: 600, sum: 60 },
        { group: "2026-01", count: 100, sum: 10 },
      ],
    });
    expect(
      await summary({ numberField: "amount", dateField: "date", to: "2026-01-31" }),
    ).toMatchObject({ count: 100, sum: 10 });
  });

  it("walks every record once across shared timestamps and an archived cursor row", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const { id: collectionId } = await runAsTenant(actor, () =>
      createCollection(prisma, actor, {
        name: "Contacts",
        fields: [{ id: "title", name: "Name", type: "text", primary: true }],
      }),
    );
    const id = (index: number) => `${collectionId}-${index}`;
    await system.collectionRecord.createMany({
      data: Array.from({ length: 7 }, (_, index) => ({
        id: id(index),
        spaceId: owner.spaceId,
        collectionId,
        values: { title: `Person ${index}` },
        updatedAt: new Date(index === 6 ? "2026-01-02" : "2026-01-01"),
      })),
    });
    const seen: string[] = [];
    let cursor: CollectionRecordCursor | null | undefined;
    do {
      const page = await runAsTenant(actor, () =>
        pageCollectionRecords(prisma, actor, {
          collectionId,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        }),
      );
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      if (cursor && seen.length === 2)
        await runAsTenant(actor, () =>
          archiveCollectionRecord(prisma, actor, collectionId, cursor!.id),
        );
    } while (cursor && seen.length < 20);
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0].map(id));

    const listed = await runAsTenant(actor, () =>
      listCollectionRecords(prisma, actor, { collectionId, limit: 3 }),
    );
    expect(listed.map((item) => item.id)).toEqual([6, 4, 3].map(id));
  });

  it("reaches a search match past the scan limit of one request", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const { id: collectionId } = await runAsTenant(actor, () =>
      createCollection(prisma, actor, {
        name: "Contacts",
        fields: [{ id: "title", name: "Name", type: "text", primary: true }],
      }),
    );
    await system.collectionRecord.createMany({
      data: Array.from({ length: 2100 }, (_, index) => ({
        spaceId: owner.spaceId,
        collectionId,
        // The other names hold both words too, so only reading them tells they don't match.
        values: { title: index === 0 ? "Jane Smith" : "Smith Jane" },
        updatedAt: new Date(Date.UTC(2026, 0, 1) + index),
      })),
    });
    const search = (cursor?: CollectionRecordCursor) =>
      runAsTenant(actor, () =>
        pageCollectionRecords(prisma, actor, { collectionId, query: "jane smith", cursor }),
      );
    const first = await search();
    expect(first.items).toEqual([]);
    expect(first.nextCursor).not.toBeNull();
    const second = await search(first.nextCursor!);
    expect(second.items.map((item) => item.values.title)).toEqual(["Jane Smith"]);
    expect(second.nextCursor).toBeNull();

    const reads = vi.spyOn(prisma.collectionRecord, "findMany");
    const listed = await runAsTenant(actor, () =>
      listCollectionRecords(prisma, actor, { collectionId, query: "smith jane", limit: 200 }),
    );
    expect(listed).toHaveLength(200);
    expect(reads).toHaveBeenCalledTimes(1);
    reads.mockRestore();
  });

  it("pages a search that matches some records by text and others by their choice", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const { id: collectionId } = await runAsTenant(actor, () =>
      createCollection(prisma, actor, {
        name: "Deals",
        fields: [
          { id: "title", name: "Name", type: "text", primary: true },
          {
            id: "stage",
            name: "Stage",
            type: "select",
            options: [{ id: "waiting", label: "In review" }],
          },
        ],
      }),
    );
    const id = (index: number) => `${collectionId}-${index}`;
    const values = [
      { title: "Review notes" },
      { title: "Acme", stage: "waiting" },
      { title: "Unrelated" },
      { title: "Review Acme", stage: "waiting" },
      { title: "Zenith", stage: "waiting" },
      { title: "Peer review" },
    ];
    await system.collectionRecord.createMany({
      data: values.map((value, index) => ({
        id: id(index),
        spaceId: owner.spaceId,
        collectionId,
        values: value,
        updatedAt: new Date("2026-01-01"),
      })),
    });
    const seen: string[] = [];
    let cursor: CollectionRecordCursor | null | undefined;
    do {
      const page = await runAsTenant(actor, () =>
        pageCollectionRecords(prisma, actor, {
          collectionId,
          query: "review",
          limit: 2,
          ...(cursor ? { cursor } : {}),
        }),
      );
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor && seen.length < 20);
    expect(seen).toEqual([5, 4, 3, 1, 0].map(id));
  });

  it("names a meeting on the calendar after its platform", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const startsAt = new Date("2026-07-20T14:00:00.000Z");
    await system.meetingSession.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        botId: owner.botId,
        provider: "recall",
        platform: "google_meet",
        status: "scheduled",
        scheduledFor: startsAt,
        expiresAt: startsAt,
      },
    });

    const range = await runAsTenant(actor, () =>
      listWorkspaceCalendarRange(prisma, actor, {
        from: new Date("2026-07-01T00:00:00.000Z"),
        to: new Date("2026-07-31T00:00:00.000Z"),
      }),
    );
    expect(range.find((entry) => entry.source === "meeting")?.title).toBe("Google Meet");
  });

  it("projects dated records and calendar entries into calendar range", async () => {
    const ownerActor = { spaceId: owner.spaceId, userId: owner.userId };
    const created = await runAsTenant(ownerActor, () =>
      createWorkspaceCalendarEntry(prisma, ownerActor, {
        title: "Launch review",
        startsAt: "2026-07-10T14:00:00.000Z",
        endsAt: "2026-07-10T15:00:00.000Z",
        allDay: false,
        status: "planned",
        notes: "Bring checklist",
      }),
    );
    expect(created.title).toBe("Launch review");

    const range = await runAsTenant(ownerActor, () =>
      listWorkspaceCalendarRange(prisma, ownerActor, {
        from: new Date("2026-07-01T00:00:00.000Z"),
        to: new Date("2026-07-31T00:00:00.000Z"),
      }),
    );
    expect(range.some((entry) => entry.recordId === created.recordId)).toBe(true);
  });

  it("leaves a meeting that was called off out of the calendar", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const startsAt = new Date("2026-07-20T14:00:00.000Z");
    const calledOffAt = new Date("2026-07-15T09:00:00.000Z");
    const meeting = (status: string, receivedAt: Date | null, closedAt: Date | null) => ({
      id: randomUUID(),
      spaceId: owner.spaceId,
      userId: owner.userId,
      botId: owner.botId,
      provider: "recall",
      platform: "zoom",
      status,
      scheduledFor: startsAt,
      receivedAt,
      closedAt,
      expiresAt: startsAt,
    });
    const shown = [
      meeting("scheduled", null, null),
      meeting("ended", startsAt, startsAt),
      meeting("failed", startsAt, startsAt),
    ];
    await system.meetingSession.createMany({
      data: [
        ...shown,
        meeting("ended", null, calledOffAt),
        // The provider reported the removal itself.
        meeting("ended", calledOffAt, calledOffAt),
      ],
    });

    const range = await runAsTenant(actor, () =>
      listWorkspaceCalendarRange(prisma, actor, {
        from: new Date("2026-07-01T00:00:00.000Z"),
        to: new Date("2026-07-31T00:00:00.000Z"),
        includeCancelled: true,
      }),
    );
    const meetings = range.filter((entry) => entry.source === "meeting");
    expect(meetings.map((entry) => entry.meetingSessionId).sort()).toEqual(
      shown.map((row) => row.id).sort(),
    );
  });

  it("does not list a failed meeting as planned while its booking remains", async () => {
    const actor = { spaceId: owner.spaceId, userId: owner.userId };
    const startsAt = new Date("2026-07-20T14:00:00.000Z");
    const sessionId = randomUUID();
    await system.meetingSession.create({
      data: {
        id: sessionId,
        spaceId: owner.spaceId,
        userId: owner.userId,
        botId: owner.botId,
        provider: "recall",
        platform: "zoom",
        status: "failed",
        scheduledFor: startsAt,
        expiresAt: startsAt,
      },
    });
    await system.meetingCalendarConnection.create({
      data: {
        id: randomUUID(),
        spaceId: owner.spaceId,
        userId: owner.userId,
        provider: "google",
        bookings: { create: { eventId: "standup", sessionId, startsAt, configDigest: "digest" } },
      },
    });

    const range = await runAsTenant(actor, () =>
      listWorkspaceCalendarRange(prisma, actor, {
        from: new Date("2026-07-01T00:00:00.000Z"),
        to: new Date("2026-07-31T00:00:00.000Z"),
      }),
    );
    expect(range.filter((entry) => entry.meetingSessionId === sessionId)).toEqual([]);
  });
});
