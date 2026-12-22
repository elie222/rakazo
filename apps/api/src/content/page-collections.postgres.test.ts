import { randomUUID } from "node:crypto";
import type {
  Actor,
  PageAccessLevel,
  ReadPageCollectionInput,
  WritePageCollectionInput,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createCollection,
  createDb,
  createThreadEvents,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  saveCollectionRecord,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantPage, revokePage } from "./page-collaboration.js";
import { pageCollections } from "./page-collections.js";
import { getPageSummary, setPageVisibility } from "./pages.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("lists on a page (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let users: string[] = [];
  let owner: Actor;
  let botId: string;
  let list: string;
  let recordId: string;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });
  afterAll(() => close?.());

  async function person() {
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `lists-${randomUUID()}` }),
    );
    users.push(identity.userId);
    const email = `${identity.userId}@rakazo.test`.toLowerCase();
    await system.user.update({
      where: { id: identity.userId },
      data: { email, emailVerified: true },
    });
    return {
      actor: { spaceId: identity.spaceId, userId: identity.userId } as Actor,
      botId: identity.botId,
      email,
    };
  }

  beforeEach(async () => {
    const created = await person();
    owner = created.actor;
    botId = created.botId;
    const collection = await runAsSystem("test fixture", () =>
      createCollection(prisma, owner, {
        name: "Expenses",
        memberOnly: true,
        fields: [
          { id: "title", name: "What", type: "text", primary: true },
          { id: "amount", name: "Amount", type: "number" },
          { id: "note", name: "Private note", type: "text" },
        ],
      }),
    );
    list = collection.id;
    recordId = await addRecord({ title: "Lunch", amount: 12.5, note: "secret" });
  });
  afterEach(async () => {
    for (const userId of users) {
      const spaces = await system.spaceMember.findMany({ where: { userId } });
      await system.page.deleteMany({ where: { userId } });
      await system.messagingIdentity.deleteMany({ where: { userId } });
      await system.organization.deleteMany({
        where: { id: { in: spaces.map(({ spaceId }) => spaceId) } },
      });
    }
    await system.user.deleteMany({ where: { id: { in: users } } });
    users = [];
  });

  const addRecord = (values: Record<string, unknown>) =>
    runAsSystem("test fixture", () =>
      saveCollectionRecord(prisma, owner, { collectionId: list, values }),
    ).then(({ id }) => id);

  async function savePage(binding: object = {}) {
    const declared = JSON.stringify({ expenses: { collection: list, ...binding } });
    const source = `/* page-sources ${declared} */\nexport default () => <Page title="Expenses" />;`;
    const page = await system.page.create({
      data: {
        spaceId: owner.spaceId,
        userId: owner.userId,
        memberUserId: owner.userId,
        botId,
        title: "Expenses",
        versions: { create: { version: 1, title: "Expenses", source, code: "", abilities: [] } },
      },
    });
    return page.id;
  }

  /** As a signed-in request would, every call runs as this person. */
  const lists = () => {
    const service = pageCollections({ prisma, events: createThreadEvents(prisma) });
    return {
      read: (viewer: Actor, input: ReadPageCollectionInput) =>
        runAsTenant(viewer, () => service.read(viewer, input)),
      write: (viewer: Actor, input: WritePageCollectionInput) =>
        runAsTenant(viewer, () => service.write(viewer, input)),
    };
  };
  const read = (viewer: Actor, pageId: string) =>
    lists().read(viewer, { pageId, sourceId: "expenses" });
  const create = (
    viewer: Actor,
    pageId: string,
    values: Record<string, unknown>,
    clientNonce: string = randomUUID(),
  ) =>
    lists().write(viewer, {
      pageId,
      sourceId: "expenses",
      change: { kind: "create", clientNonce, values },
    });
  const share = (pageId: string, spaceAccess?: PageAccessLevel) =>
    runAsTenant(owner, () =>
      setPageVisibility(
        {
          prisma,
          webOrigin: "https://rakazo.test",
          events: createThreadEvents(prisma),
        } as Parameters<typeof setPageVisibility>[0],
        owner,
        { pageId, visibility: "people", spaceAccess },
        new AbortController().signal,
      ),
    );
  const invite = (pageId: string, email: string, access?: PageAccessLevel) =>
    runAsTenant(owner, () =>
      grantPage({ prisma, events: createThreadEvents(prisma) }, owner, { pageId, email, access }),
    );
  const everything = ["create", "update", "delete"];

  it("has open copies read again when someone's access changes or ends", async () => {
    const pageId = await savePage({ allow: everything });
    const { email } = await person();
    await share(pageId);
    let signals = 0;
    const events = {
      ...createThreadEvents(prisma),
      publishSpaceChange: async (_spaceId: string, kind: string) => {
        if (kind === "collections") signals += 1;
      },
    };
    const { id: grantId } = await runAsTenant(owner, () =>
      grantPage({ prisma, events }, owner, { pageId, email, access: "edit" }),
    );
    expect(signals).toBe(1);
    await runAsTenant(owner, () => revokePage({ prisma, events }, owner, { pageId, grantId }));
    expect(signals).toBe(2);
  });

  it("shows the owner's private list to nobody else until the page is shared", async () => {
    const pageId = await savePage({ allow: everything });
    const other = await person();
    expect(await read(owner, pageId)).toMatchObject({
      name: "Expenses",
      records: [{ id: recordId, values: { title: "Lunch", amount: 12.5 } }],
      can: everything,
    });
    await expect(read(other.actor, pageId)).rejects.toThrow();
    await expect(create(other.actor, pageId, { title: "x" })).rejects.toThrow();
  });

  it("lets an invited viewer read and an invited editor change, only while invited", async () => {
    const pageId = await savePage({ allow: everything });
    const viewer = await person();
    const editor = await person();
    await share(pageId);
    // View is what an invitation gives unless the owner says otherwise.
    await invite(pageId, viewer.email);
    const { id: grantId } = await invite(pageId, editor.email, "edit");

    expect(await read(viewer.actor, pageId)).toMatchObject({ can: [], records: [{}] });
    await expect(create(viewer.actor, pageId, { title: "x" })).rejects.toThrow("can't make this");
    const { record } = await create(editor.actor, pageId, { title: "Taxi", amount: 30 });
    expect((await read(owner, pageId)).records.map(({ id }) => id)).toEqual([record!.id, recordId]);

    await system.pageGrant.delete({ where: { id: grantId } });
    await expect(read(editor.actor, pageId)).rejects.toThrow();
  });

  it("opens to everyone in the Space as shared, and to nobody outside it", async () => {
    const pageId = await savePage({ allow: ["create"] });
    const member = await person();
    const outsider = await person();
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
    });
    // Joining the organization joins its first Space.
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: member.actor.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await share(pageId, "view");
    expect(await read(member.actor, pageId)).toMatchObject({ can: [] });
    await expect(read(outsider.actor, pageId)).rejects.toThrow();
    await share(pageId, "edit");
    expect(await read(member.actor, pageId)).toMatchObject({ can: ["create"] });
    expect(await getPageSummary(system, owner, pageId)).toMatchObject({ spaceWide: true });
    await system.spaceMember.deleteMany({
      where: { spaceId: owner.spaceId, userId: member.actor.userId },
    });
    await expect(read(member.actor, pageId)).rejects.toThrow();
  });

  it("does only what the page declares, even for its owner", async () => {
    const pageId = await savePage({ fields: ["title", "amount"], allow: ["create"] });
    const { fields, records } = await read(owner, pageId);
    expect(fields.map(({ id }) => id)).toEqual(["title", "amount"]);
    expect(records[0]!.values).toEqual({ title: "Lunch", amount: 12.5 });
    await expect(create(owner, pageId, { title: "x", note: "y" })).rejects.toThrow(
      'no field "note"',
    );
    for (const change of [
      { kind: "update", recordId, values: { title: "x" } },
      { kind: "delete", recordId },
      { kind: "restore", recordId },
    ] as const)
      await expect(lists().write(owner, { pageId, sourceId: "expenses", change })).rejects.toThrow(
        "can't make this",
      );
    await expect(lists().read(owner, { pageId, sourceId: "other" })).rejects.toThrow();
  });

  it("adds a record once when a request is repeated, and brings back a deleted one", async () => {
    const pageId = await savePage({ allow: everything });
    const nonce = randomUUID();
    const first = await create(owner, pageId, { title: "Taxi" }, nonce);
    expect(await create(owner, pageId, { title: "Taxi" }, nonce)).toEqual(first);
    const { id } = first.record!;
    const change = (kind: "delete" | "restore") =>
      lists().write(owner, {
        pageId,
        sourceId: "expenses",
        change: { kind, recordId: id },
      });
    expect(await change("delete")).toEqual({ record: null });
    expect((await read(owner, pageId)).records).toHaveLength(1);
    expect(await change("restore")).toMatchObject({ record: { values: { title: "Taxi" } } });
  });

  it("reads a long list in full, in batches", async () => {
    const pageId = await savePage();
    await system.collectionRecord.createMany({
      data: Array.from({ length: 600 }, (_, index) => ({
        spaceId: owner.spaceId,
        collectionId: list,
        values: { title: `Row ${index}` },
      })),
    });
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const batch = await lists().read(owner, { pageId, sourceId: "expenses", cursor });
      for (const { id } of batch.records) seen.add(id);
      cursor = batch.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.size).toBe(601);
  });

  it("refuses a public link", async () => {
    const pageId = await savePage();
    const deps = {
      prisma,
      webOrigin: "https://rakazo.test",
      secrets: { put: async () => ({ id: randomUUID(), ciphertext: "x" }), delete: async () => {} },
    } as unknown as Parameters<typeof setPageVisibility>[0];
    await expect(
      runAsTenant(owner, () =>
        setPageVisibility(
          deps,
          owner,
          { pageId, visibility: "link" },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ code: "PAGE_LISTS_LINK" });
  });
});
