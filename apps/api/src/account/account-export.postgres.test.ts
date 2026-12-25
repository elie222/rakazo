import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { LocalAgentHomeStore } from "@rakazo/adapters";
import type { AccountExportRecord, Actor } from "@rakazo/contracts";
import {
  AccountExportManifestSchema,
  AccountExportRecordSchema,
  accountExportPaths,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  createDb,
  createThreadMessage,
  LocalKeyProvider,
  masterKeysFromEnv,
  readAccountExport,
  runAsSystem,
} from "@rakazo/db";
import { unzipSync, zipSync } from "fflate";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportBotManifest } from "../bots/bot-export.js";
import { mountAccountExportRoute } from "./account-export.js";
import { importAccount } from "./account-import.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("account export (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const exporter = `export-user-${suffix}`;
  const other = `export-other-${suffix}`;
  const importer = `export-importer-${suffix}`;
  const importerOrg = `export-importer-org-${suffix}`;
  const importerSpace = `export-importer-space-${suffix}`;
  const personalOrg = `export-personal-${suffix}`;
  const sharedOrg = `export-shared-${suffix}`;
  const ownedSpace = `export-owned-${suffix}`;
  const sharedSpace = `export-shared-space-${suffix}`;
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;

  beforeAll(() =>
    runAsSystem("test fixture", async () => {
      // The derived key keeps rows from other suites sharing this database readable.
      const keyProvider = new LocalKeyProvider([
        { id: "export-test", key: randomBytes(32) },
        ...masterKeysFromEnv(),
      ]);
      db = createDb(databaseUrl!, { keyProvider, encryptContent: true });
      prisma = db.prisma;
      const now = new Date();
      await prisma.user.createMany({
        data: [exporter, other, importer].map((id) => ({
          id,
          name: id,
          email: `${id}@rakazo.test`,
          emailVerified: false,
        })),
      });
      await prisma.organization.createMany({
        data: [personalOrg, sharedOrg, importerOrg].map((id) => ({
          id,
          name: id,
          slug: id,
          createdAt: now,
        })),
      });
      await prisma.space.createMany({
        data: [
          { id: ownedSpace, organizationId: personalOrg, name: "Mine", isDefault: true },
          { id: sharedSpace, organizationId: sharedOrg, name: "Theirs", isDefault: true },
          { id: importerSpace, organizationId: importerOrg, name: "General", isDefault: true },
        ],
      });
      // Members join each organization's default space by trigger.
      await prisma.member.createMany({
        data: [
          { org: personalOrg, user: exporter },
          { org: sharedOrg, user: other },
          { org: sharedOrg, user: exporter },
          { org: importerOrg, user: importer },
        ].map(({ org, user }) => ({
          id: `${org}-${user}`,
          organizationId: org,
          userId: user,
          role: "owner",
          createdAt: now,
        })),
      });
      await prisma.spaceMember.updateMany({
        where: { spaceId: sharedSpace, userId: exporter },
        data: { role: "member" },
      });
      await prisma.spaceMember.updateMany({
        where: { spaceId: ownedSpace, userId: exporter },
        data: { role: "owner" },
      });
      await prisma.spaceMember.updateMany({
        where: { spaceId: sharedSpace, userId: other },
        data: { role: "owner" },
      });

      const bot = (id: string, spaceId: string, userId: string, conversationMode = "shared") =>
        prisma.bot.create({
          data: { id, spaceId, userId, name: id, color: "blue", conversationMode },
        });
      await bot(`mine-${suffix}`, ownedSpace, exporter, "private");
      await bot(`mine-shared-${suffix}`, sharedSpace, exporter);
      await bot(`theirs-${suffix}`, sharedSpace, other);
      const thread = await prisma.thread.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          botId: `mine-${suffix}`,
          historyCompactionSummary: "Summary mentions PERIWINKLE",
        },
      });
      const firstMessage = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "user",
        blocks: [{ kind: "text", text: "The codeword is MARIGOLD" }],
      });
      const reply = await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId: `mine-${suffix}`,
        blocks: [{ kind: "text", text: "Noted" }],
        replyQuotes: [{ messageId: firstMessage.id, quote: "MARIGOLD" }],
      });
      await prisma.message.update({
        where: { id: reply.id },
        data: { pinnedAt: now },
      });
      const source = (heading: string) => `export default () => <Page title="${heading}" />;`;
      const page = await prisma.page.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          botId: `mine-${suffix}`,
          title: "Launch plan",
          currentVersion: 2,
          pinnedAt: now,
          visibility: "link",
          shareTokenHash: `share-hash-${suffix}`,
          versions: {
            create: [1, 2].map((version) => ({
              version,
              title: "Launch plan",
              source: source(`Draft ${version}`),
              code: "",
            })),
          },
        },
      });
      await createThreadMessage(prisma, {
        threadId: thread.id,
        role: "bot",
        botId: `mine-${suffix}`,
        blocks: [
          { kind: "page", pageId: page.id, version: 2, title: "Launch plan" },
          { kind: "text", text: `Updated [Launch plan](page:${page.id}).` },
          // Messages to other bots name pages too; their links must follow the page's new id.
          {
            kind: "bot_message_sent",
            toBotId: `elsewhere-${suffix}`,
            toBotName: "Elsewhere",
            text: `Built [Launch plan](page:${page.id}) for you.`,
          },
        ],
      });
      // A background helper works in a thread of its own; its id sorts after the bot's thread.
      const helperThread = await prisma.thread.create({
        data: {
          id: `zz-helper-${suffix}`,
          spaceId: ownedSpace,
          userId: exporter,
          helperBotId: `mine-${suffix}`,
        },
      });
      await createThreadMessage(prisma, {
        threadId: helperThread.id,
        role: "bot",
        botId: `mine-${suffix}`,
        blocks: [{ kind: "text", text: "Helper found SAFFRON" }],
      });
      const theirHelperThread = await prisma.thread.create({
        data: { spaceId: sharedSpace, userId: other, helperBotId: `theirs-${suffix}` },
      });
      await createThreadMessage(prisma, {
        threadId: theirHelperThread.id,
        role: "bot",
        botId: `theirs-${suffix}`,
        blocks: [{ kind: "text", text: "Their helper's notes" }],
      });
      const theirThread = await prisma.thread.create({
        data: { spaceId: sharedSpace, userId: other, botId: `theirs-${suffix}` },
      });
      await createThreadMessage(prisma, {
        threadId: theirThread.id,
        role: "user",
        blocks: [{ kind: "text", text: "Private to someone else" }],
      });
      const document = await prisma.memoryDocument.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          scope: "user",
          path: "notes.md",
          content: "Remember TANGERINE",
        },
      });
      await prisma.memoryRevision.create({
        data: { documentId: document.id, revision: 1, content: "Remember TANGERINE" },
      });
      await prisma.memoryDocument.create({
        data: {
          spaceId: sharedSpace,
          userId: other,
          scope: "user",
          path: "theirs.md",
          content: "Not yours",
        },
      });
      const root = await prisma.artifact.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          botId: `mine-${suffix}`,
          name: "plan.txt",
          mimeType: "text/plain",
          size: 4,
          hash: "hash-1",
          storageKey: `blob-1-${suffix}`,
        },
      });
      await prisma.artifact.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          botId: `mine-${suffix}`,
          name: "plan.txt",
          mimeType: "text/plain",
          size: 4,
          hash: "hash-2",
          storageKey: `blob-2-${suffix}`,
          rootArtifactId: root.id,
          version: 2,
        },
      });
      await prisma.agentSkill.createMany({
        data: [
          { spaceId: ownedSpace, userId: exporter, name: "Mine", description: "", content: "x" },
          {
            spaceId: ownedSpace,
            userId: exporter,
            name: "Builtin",
            description: "",
            content: "x",
            source: "builtin",
          },
        ],
      });
      for (const spaceId of [ownedSpace, sharedSpace]) {
        const board = await prisma.board.create({ data: { spaceId, name: `Board ${spaceId}` } });
        const field = await prisma.ticketField.create({
          data: {
            boardId: board.id,
            spaceId,
            name: "Due",
            type: "date",
            required: true,
            choices: [],
          },
        });
        const ticket = await prisma.ticket.create({
          data: {
            boardId: board.id,
            spaceId,
            number: 1,
            title: `Ticket in ${spaceId}`,
            assigneeBotId: spaceId === ownedSpace ? `mine-${suffix}` : `theirs-${suffix}`,
            createdByUserId: spaceId === ownedSpace ? exporter : other,
            archivedAt: spaceId === ownedSpace ? new Date("2026-06-01T00:00:00.000Z") : null,
            fieldValues: {
              create: { fieldId: field.id, spaceId, dateValue: new Date("2027-02-28T00:00:00Z") },
            },
          },
        });
        await prisma.ticketComment.create({
          data: { ticketId: ticket.id, spaceId, authorUserId: exporter, body: "Looks good" },
        });
      }
    }),
  );

  afterAll(async () => {
    if (!db) return;
    await runAsSystem("test fixture", async () => {
      await prisma.organization.deleteMany({
        where: { id: { in: [personalOrg, sharedOrg, importerOrg] } },
      });
      await prisma.user.deleteMany({ where: { id: { in: [exporter, other, importer] } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("keeps later encrypted bot documents if the last row of a page disappears", async () => {
    await runAsSystem("test fixture", async () => {
      const botId = `mine-${suffix}`;
      const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
      const docs = Array.from({ length: 257 }, (_, i) => ({
        id: `doc-${suffix}-${String(i).padStart(3, "0")}`,
        spaceId: ownedSpace,
        userId: exporter,
        botId,
        scope: "bot",
        path: `note-${i}.md`,
        content: `Note ${i}`,
      }));
      await prisma.memoryDocument.createMany({ data: docs });
      try {
        const reader = prisma.$extends({
          query: {
            memoryDocument: {
              async findMany({ args, query }) {
                const rows = await query(args);
                await prisma.memoryDocument.deleteMany({ where: { id: docs[255]!.id } });
                return rows;
              },
            },
          },
        });
        const manifest = await exportBotManifest(
          {
            prisma: reader as unknown as PrismaClient,
            home: { exportHome: async function* () {} },
          },
          {
            userId: exporter,
            spaceId: ownedSpace,
            email: "export@example.test",
            isDeploymentOwner: false,
          },
          {
            id: botId,
            name: "Writer",
            description: "",
            instructions: "",
            color: "#22C55E",
            avatarSet: "graphic",
            thread,
            computer: { homeKey: "home", scope: "team" },
          } as Parameters<typeof exportBotManifest>[2],
        );
        expect(await prisma.memoryDocument.count({ where: { botId } })).toBe(256);
        expect(manifest.memory.at(-1)?.content).toBe("Note 256");
        expect(manifest.history[0]?.blocks).toEqual([
          { kind: "text", text: "The codeword is MARIGOLD" },
        ]);
      } finally {
        await prisma.memoryDocument.deleteMany({ where: { botId } });
      }
    });
  });

  it("refuses a link once the account is deactivated", async () => {
    const app = new Hono();
    mountAccountExportRoute(app, {
      prisma,
      auth: {
        readAccountExportToken: async (token) => (token === "good" ? exporter : null),
        spendAccountExportToken: async (token) => (token === "good" ? exporter : null),
      },
      artifacts: { get: async (key) => new TextEncoder().encode(`bytes:${key}`) },
      home: { exportHome: async function* () {} },
    });
    const setDeactivated = (deactivatedAt: Date | null) =>
      runAsSystem("test fixture", () =>
        prisma.user.update({ where: { id: exporter }, data: { deactivatedAt } }),
      );
    await setDeactivated(new Date());
    try {
      expect((await app.request("/api/account/export?token=good")).status).toBe(410);
    } finally {
      await setDeactivated(null);
    }
  });

  it("downloads only the exporter's content, decrypted", async () => {
    const app = new Hono();
    mountAccountExportRoute(app, {
      prisma,
      auth: {
        readAccountExportToken: async (token) => (token === "good" ? exporter : null),
        spendAccountExportToken: async (token) => (token === "good" ? exporter : null),
      },
      artifacts: { get: async (key) => new TextEncoder().encode(`bytes:${key}`) },
      home: { exportHome: async function* () {} },
    });
    const response = await app.request("/api/account/export?token=good");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename="rakazo-export-\d{4}-\d{2}-\d{2}\.zip"$/,
    );
    const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const decode = (path: string) => new TextDecoder().decode(entries[path]);
    const manifest = AccountExportManifestSchema.parse(JSON.parse(decode("manifest.json")));
    expect(manifest.spaces.map((space) => space.id).sort()).toEqual(
      [ownedSpace, sharedSpace].sort(),
    );
    const records = (spaceId: string): AccountExportRecord[] =>
      decode(accountExportPaths.records(spaceId))
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .map((line) => AccountExportRecordSchema.parse(JSON.parse(line)));

    const owned = records(ownedSpace);
    expect(owned.map((record) => record.type)).toEqual([
      "bot",
      "page",
      "page_version",
      "page_version",
      "thread",
      "message",
      "message",
      "message",
      "thread",
      "message",
      "artifact",
      "artifact",
      "memory_document",
      "memory_revision",
      "agent_skill",
      "board",
      "ticket_field",
      "ticket",
      "ticket_comment",
    ]);
    const owns = <T extends AccountExportRecord["type"]>(type: T) =>
      owned.filter(
        (record): record is Extract<AccountExportRecord, { type: T }> => record.type === type,
      );
    expect(owns("thread")[0]!.historyCompactionSummary).toBe("Summary mentions PERIWINKLE");
    expect(owns("thread")[1]).toMatchObject({
      id: `zz-helper-${suffix}`,
      botId: null,
      groupId: null,
      helperBotId: `mine-${suffix}`,
    });
    expect(owns("message")[3]).toMatchObject({
      threadId: `zz-helper-${suffix}`,
      blocks: [{ kind: "text", text: "Helper found SAFFRON" }],
    });
    expect(owns("message")[0]!.blocks).toEqual([
      { kind: "text", text: "The codeword is MARIGOLD" },
    ]);
    expect(owns("message")[1]).toMatchObject({
      pinnedAt: expect.any(String),
      replyQuotes: [{ messageId: owns("message")[0]!.id, quote: "MARIGOLD" }],
    });
    expect(owns("page_version").map((version) => version.source)).toEqual([
      'export default () => <Page title="Draft 1" />;',
      'export default () => <Page title="Draft 2" />;',
    ]);
    // A page's link belongs to this install, so nothing of it leaves.
    expect(decode(accountExportPaths.records(ownedSpace))).not.toContain(`share-hash-${suffix}`);
    expect(owns("memory_document")[0]!.content).toBe("Remember TANGERINE");
    expect(owns("memory_revision")[0]!.content).toBe("Remember TANGERINE");
    expect(owns("artifact").map((artifact) => artifact.version)).toEqual([1, 2]);
    expect(owns("ticket_field")[0]).toMatchObject({
      name: "Due",
      fieldType: "date",
      required: true,
      choices: [],
    });
    expect(owns("ticket")[0]).toMatchObject({
      assigneeBotId: `mine-${suffix}`,
      createdByExporter: true,
      fields: [{ fieldId: owns("ticket_field")[0]!.id, value: "2027-02-28" }],
    });
    for (const artifact of owns("artifact"))
      expect(entries[accountExportPaths.artifact(ownedSpace, artifact.id)]).toBeDefined();
    const rawBlocks = await db.pool.query<{ blocks: string }>(
      'SELECT blocks::text AS blocks FROM messages WHERE "threadId" = $1',
      [owns("thread")[0]!.id],
    );
    expect(rawBlocks.rows.map((row) => row.blocks).join()).not.toContain("MARIGOLD");

    const shared = records(sharedSpace);
    expect(shared).toEqual([expect.objectContaining({ type: "bot", id: `mine-shared-${suffix}` })]);
    expect(decode(accountExportPaths.records(sharedSpace))).not.toContain(other);
  });

  it("lists only files whose records it wrote, even if one is saved meanwhile", async () => {
    const source = await readAccountExport(prisma, exporter);
    const owned = source.spaces.find((space) => space.id === ownedSpace)!;
    const written: string[] = [];
    for await (const record of owned.records())
      if (record.type === "artifact") written.push(record.id);
    const late = await runAsSystem("test fixture", () =>
      prisma.artifact.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          name: "late.txt",
          mimeType: "text/plain",
          size: 1,
          hash: "late",
          storageKey: `late-${suffix}`,
        },
      }),
    );
    try {
      const listed: string[] = [];
      for await (const artifact of owned.artifacts()) listed.push(artifact.id);
      expect(listed).toEqual(written);
      expect(listed).not.toContain(late.id);
    } finally {
      await runAsSystem("test fixture", () => prisma.artifact.delete({ where: { id: late.id } }));
    }
  });

  it("leaves out memory revisions saved after the document was read", async () => {
    const source = await readAccountExport(prisma, exporter);
    const owned = source.spaces.find((space) => space.id === ownedSpace)!;
    const revisions: number[] = [];
    const doc = await runAsSystem("test fixture", () =>
      prisma.memoryDocument.create({
        data: {
          spaceId: ownedSpace,
          userId: exporter,
          scope: "user",
          path: "live.md",
          content: "first",
        },
      }),
    );
    try {
      await runAsSystem("test fixture", () =>
        prisma.memoryRevision.create({
          data: { documentId: doc.id, revision: 1, content: "first" },
        }),
      );
      for await (const record of owned.records()) {
        if (record.type === "memory_document" && record.id === doc.id) {
          await runAsSystem("test fixture", () =>
            prisma.$transaction(async (tx) => {
              await tx.memoryDocument.update({
                where: { id: doc.id },
                data: { revision: 2, content: "second" },
              });
              await tx.memoryRevision.create({
                data: { documentId: doc.id, revision: 2, content: "second" },
              });
            }),
          );
        }
        if (record.type === "memory_revision" && record.documentId === doc.id)
          revisions.push(record.revision);
      }
      expect(revisions).toEqual([1]);
    } finally {
      await runAsSystem("test fixture", () =>
        prisma.memoryDocument.delete({ where: { id: doc.id } }),
      );
    }
  });

  it("leaves out a page version saved after the page was read", async () => {
    const source = await readAccountExport(prisma, exporter);
    const owned = source.spaces.find((space) => space.id === ownedSpace)!;
    const versions: number[] = [];
    let saved: { id: string; pageId: string } | undefined;
    try {
      for await (const record of owned.records()) {
        if (record.type === "page_version") versions.push(record.version);
        if (record.type !== "page") continue;
        expect(record.currentVersion).toBe(2);
        // A save commits between the page row and its versions being read.
        saved = await runAsSystem("test fixture", () =>
          prisma.$transaction(async (tx) => {
            await tx.page.update({ where: { id: record.id }, data: { currentVersion: 3 } });
            return tx.pageVersion.create({
              data: { pageId: record.id, version: 3, title: "Launch plan", source: "", code: "" },
            });
          }),
        );
      }
      expect(versions).toEqual([1, 2]);
    } finally {
      if (saved)
        await runAsSystem("test fixture", () =>
          prisma.$transaction(async (tx) => {
            await tx.pageVersion.delete({ where: { id: saved!.id } });
            await tx.page.update({ where: { id: saved!.pageId }, data: { currentVersion: 2 } });
          }),
        );
    }
  });

  it("imports into another account with the same content", async () => {
    const blobs = new Map<string, Uint8Array>();
    const exportApp = new Hono();
    mountAccountExportRoute(exportApp, {
      prisma,
      auth: {
        readAccountExportToken: async (token) => token,
        spendAccountExportToken: async (token) => token,
      },
      artifacts: { get: async (key) => blobs.get(key) ?? new TextEncoder().encode(`bytes:${key}`) },
      home: { exportHome: async function* () {} },
    });
    const download = async (userId: string) =>
      new Uint8Array(
        await (await exportApp.request(`/api/account/export?token=${userId}`)).arrayBuffer(),
      );
    const archive = await download(exporter);

    const root = await mkdtemp(path.join(tmpdir(), "rakazo-account-roundtrip-"));
    const noop = new Proxy({}, { get: () => async () => undefined });
    const actor: Actor = {
      userId: importer,
      spaceId: importerSpace,
      email: `${importer}@rakazo.test`,
      isDeploymentOwner: false,
    };
    try {
      const result = await importAccount(
        {
          prisma,
          artifacts: {
            put: async ({ bytes }: { bytes: Uint8Array }) => {
              const id = `roundtrip-${blobs.size}-${suffix}`;
              blobs.set(id, bytes);
              return { id, hash: "" };
            },
            remove: async (id: string) => void blobs.delete(id),
          } as never,
          home: new LocalAgentHomeStore(root),
          sandbox: noop as SandboxProvider,
          jobs: noop as JobPublisher,
          memoryProviders: { resolve: async () => null },
          dataDir: root,
          maxArtifactBytes: 1024 * 1024,
        },
        actor,
        (async function* () {
          yield archive;
        })(),
      );
      expect(result.spaces.map((space) => space.name).sort()).toEqual(["Mine", "Theirs"]);

      const records = (bytes: Uint8Array, spaceId: string) =>
        new TextDecoder()
          .decode(unzipSync(bytes)[accountExportPaths.records(spaceId)])
          .trimEnd()
          .split("\n")
          .filter(Boolean)
          .map((line) => AccountExportRecordSchema.parse(JSON.parse(line)));
      /** What a person sees: content and structure, not ids, owners or default rows. */
      const content = (list: AccountExportRecord[]) => {
        // A page is named by its title, so a message still pointing at the old id shows.
        const pages = list.flatMap((record) =>
          record.type === "page" ? [[record.id, record.title] as const] : [],
        );
        const named = (text: string) =>
          pages.reduce((out, [id, title]) => out.replaceAll(id, `<${title}>`), text);
        return list.flatMap((record) => {
          switch (record.type) {
            case "bot":
              return [`bot ${record.name} ${record.instructions} ${record.conversationMode}`];
            case "thread":
              // Every imported bot gets its thread; the fixture's bots were inserted without one.
              return record.historyCompactionSummary
                ? [`thread ${record.historyCompactionSummary}`]
                : [];
            case "message": {
              const quotes = record.replyQuotes?.map(({ messageId, quote }) => {
                const source = list.find(
                  (item) => item.type === "message" && item.id === messageId,
                );
                return { seq: source?.type === "message" ? source.seq : null, quote };
              });
              return [
                `message ${record.seq} ${record.role} ${named(JSON.stringify(record.blocks))}`,
                `pin ${record.pinnedAt ?? ""} quotes ${JSON.stringify(quotes ?? [])}`,
              ];
            }
            case "page":
              return [`page ${record.title} v${record.currentVersion} ${record.pinnedAt !== null}`];
            case "page_version":
              return [`page version ${named(record.pageId)} v${record.version} ${record.source}`];
            case "artifact":
              return [`artifact ${record.name} v${record.version}`];
            case "memory_document":
              return record.path === "notes.md" ? [`memory ${record.content}`] : [];
            case "memory_revision":
              return record.content.includes("TANGERINE") ? [`revision ${record.content}`] : [];
            case "agent_skill":
              return [`skill ${record.name}`];
            case "board":
              return [`board ${record.name}`];
            case "ticket_field":
              return [`field ${record.name} ${record.fieldType} ${record.required}`];
            case "ticket":
              return [
                `ticket ${record.number} ${record.title} ${record.createdByExporter} ${record.archivedAt} ${record.fields.map((field) => field.value)}`,
              ];
            case "ticket_comment":
              return [`comment ${record.body} ${record.authoredByExporter}`];
            default:
              return [];
          }
        });
      };

      expect(
        records(archive, ownedSpace).flatMap((record) =>
          record.type === "bot" ? [record.conversationMode] : [],
        ),
      ).toEqual(["private"]);
      const again = await download(importer);
      const imported = new Map(result.spaces.map((space) => [space.name, space.id]));
      expect(content(records(again, imported.get("Mine")!))).toEqual(
        content(records(archive, ownedSpace)),
      );
      expect(content(records(again, imported.get("Theirs")!))).toEqual(
        content(records(archive, sharedSpace)),
      );
      const artifactBytes = (list: Uint8Array, spaceId: string) =>
        records(list, spaceId)
          .filter((record) => record.type === "artifact")
          .map((record) =>
            new TextDecoder().decode(
              unzipSync(list)[accountExportPaths.artifact(spaceId, record.id)],
            ),
          );
      expect(artifactBytes(again, imported.get("Mine")!)).toEqual(
        artifactBytes(archive, ownedSpace),
      );
      // The page arrives private, with its viewer code compiled for this install.
      expect(
        await runAsSystem("test check", () =>
          prisma.page.findFirst({
            where: { spaceId: imported.get("Mine")! },
            select: {
              visibility: true,
              shareTokenHash: true,
              versions: { where: { version: 2 }, select: { code: true } },
            },
          }),
        ),
      ).toEqual({
        visibility: "private",
        shareTokenHash: null,
        versions: [{ code: expect.stringContaining('title: "Draft 2"') }],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("carries the exporter's own private chats and memory, and restores those with their bots", async () => {
    const member = `export-private-member-${suffix}`;
    const teammate = `export-private-teammate-${suffix}`;
    const org = `export-private-org-${suffix}`;
    const space = `export-private-space-${suffix}`;
    const ownBot = `own-private-${suffix}`;
    const teamBot = `team-private-${suffix}`;
    const seeded = await runAsSystem("test fixture", async () => {
      const now = new Date();
      await prisma.user.createMany({
        data: [member, teammate].map((id) => ({
          id,
          name: id,
          email: `${id}@rakazo.test`,
          emailVerified: false,
        })),
      });
      await prisma.organization.create({ data: { id: org, name: org, slug: org, createdAt: now } });
      await prisma.space.create({
        data: { id: space, organizationId: org, name: "Private", isDefault: true },
      });
      await prisma.member.createMany({
        data: [member, teammate].map((userId) => ({
          id: `${org}-${userId}`,
          organizationId: org,
          userId,
          role: userId === teammate ? "owner" : "member",
          createdAt: now,
        })),
      });
      for (const [id, userId] of [
        [ownBot, member],
        [teamBot, teammate],
      ] as const)
        await prisma.bot.create({
          data: {
            id,
            spaceId: space,
            userId,
            name: id,
            color: "blue",
            conversationMode: "private",
          },
        });
      const chat = async (userId: string, botId: string, text: string) => {
        const thread = await prisma.thread.create({
          data: { spaceId: space, userId, memberUserId: userId, memberBotId: botId },
        });
        await createThreadMessage(prisma, {
          threadId: thread.id,
          role: "user",
          blocks: [{ kind: "text", text }],
        });
        return thread.id;
      };
      const memory = async (userId: string, botId: string, content: string, threadId?: string) => {
        const document = await prisma.memberMemoryDocument.create({
          data: { spaceId: space, botId, memberUserId: userId, path: "notes.md", content },
        });
        await prisma.memberMemoryRevision.create({
          data: { documentId: document.id, revision: 1, content, sourceThreadId: threadId },
        });
      };
      const ownChat = await chat(member, ownBot, "Own bot hears AMBER");
      // A private bot's mute lives on the member's own chat with it.
      await prisma.threadRead.create({
        data: { threadId: ownChat, userId: member, spaceId: space, muted: true },
      });
      await chat(member, teamBot, "Team bot hears COBALT");
      await chat(teammate, teamBot, "Teammate whispers VERMILION");
      await chat(teammate, ownBot, "Teammate tells your bot OCHRE");
      await memory(member, ownBot, "Own note AMBER", ownChat);
      await memory(member, teamBot, "Team note COBALT");
      await memory(teammate, teamBot, "Teammate note VERMILION");
      await memory(teammate, ownBot, "Teammate note OCHRE");
      return { ownChat };
    });
    const exportApp = new Hono();
    mountAccountExportRoute(exportApp, {
      prisma,
      auth: {
        readAccountExportToken: async (token) => token,
        spendAccountExportToken: async (token) => token,
      },
      artifacts: { get: async () => new Uint8Array() },
      home: { exportHome: async function* () {} },
    });
    const download = async (userId: string) =>
      new Uint8Array(
        await (await exportApp.request(`/api/account/export?token=${userId}`)).arrayBuffer(),
      );
    const recordsOf = (bytes: Uint8Array, spaceId: string) =>
      new TextDecoder().decode(unzipSync(bytes)[accountExportPaths.records(spaceId)]);
    const archive = await download(member);
    const text = recordsOf(archive, space);
    for (const word of ["AMBER", "COBALT"]) expect(text).toContain(word);
    for (const word of ["VERMILION", "OCHRE"]) expect(text).not.toContain(word);
    const records = text
      .trimEnd()
      .split("\n")
      .map((line) => AccountExportRecordSchema.parse(JSON.parse(line)));
    expect(
      records.flatMap((record) =>
        record.type === "thread" && record.memberBotId
          ? [[record.memberBotId, record.memberBotName]]
          : [],
      ),
    ).toEqual(
      expect.arrayContaining([
        [ownBot, ownBot],
        [teamBot, teamBot],
      ]),
    );
    expect(
      records.find((record) => record.type === "member_memory_revision" && record.sourceThreadId),
    ).toMatchObject({ sourceThreadId: seeded.ownChat });
    expect(records.find((record) => record.type === "bot" && record.id === ownBot)).toMatchObject({
      muted: true,
    });

    const root = await mkdtemp(path.join(tmpdir(), "rakazo-account-private-"));
    const noop = new Proxy({}, { get: () => async () => undefined });
    const importArchive = (bytes: Uint8Array) =>
      importAccount(
        {
          prisma,
          artifacts: { put: async () => ({ id: "", hash: "" }), remove: async () => {} } as never,
          home: new LocalAgentHomeStore(root),
          sandbox: noop as SandboxProvider,
          jobs: noop as JobPublisher,
          memoryProviders: { resolve: async () => null },
          dataDir: root,
          maxArtifactBytes: 1024 * 1024,
        },
        {
          userId: importer,
          spaceId: importerSpace,
          email: `${importer}@rakazo.test`,
          isDeploymentOwner: false,
        },
        (async function* () {
          yield bytes;
        })(),
      );
    try {
      const result = await importArchive(archive);
      const importedSpace = result.spaces[0]!.id;
      // The own bot's chat and memory come back as the importer's; the team bot's stay behind.
      const restored = await runAsSystem("test check", () =>
        prisma.thread.findMany({
          where: { spaceId: importedSpace, memberUserId: { not: null } },
          select: {
            memberUserId: true,
            memberBot: { select: { name: true, conversationMode: true } },
            messages: { select: { blocks: true } },
          },
        }),
      );
      expect(restored).toEqual([
        {
          memberUserId: importer,
          memberBot: { name: ownBot, conversationMode: "private" },
          messages: [{ blocks: [{ kind: "text", text: "Own bot hears AMBER" }] }],
        },
      ]);
      const again = recordsOf(await download(importer), importedSpace);
      for (const word of ["Own bot hears AMBER", "Own note AMBER"]) expect(again).toContain(word);
      expect(again).not.toContain("COBALT");

      // A left-out chat still claims its ids, and naming another owner cannot shed its privacy.
      const files = unzipSync(archive);
      const tampered = (change: (records: AccountExportRecord[]) => void) => {
        const rows = text
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as AccountExportRecord);
        change(rows);
        const lines = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
        return zipSync({
          ...files,
          [accountExportPaths.records(space)]: new TextEncoder().encode(lines),
        });
      };
      const leftOutChat = (rows: AccountExportRecord[]) =>
        rows.find(
          (row): row is Extract<AccountExportRecord, { type: "thread" }> =>
            row.type === "thread" && row.memberBotId === teamBot,
        )!;
      const ownBotRecord = records.find((row) => row.type === "bot" && row.name === ownBot)!;
      await expect(
        importArchive(
          tampered((rows) => {
            leftOutChat(rows).helperBotId = ownBotRecord.id;
          }),
        ),
      ).rejects.toThrow();
      await expect(
        importArchive(
          tampered((rows) => {
            const chat = leftOutChat(rows);
            const message = rows.find((row) => row.type === "message" && row.threadId === chat.id)!;
            message.id = chat.id;
          }),
        ),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await runAsSystem("test fixture", async () => {
        await prisma.organization.deleteMany({ where: { id: org } });
        await prisma.user.deleteMany({ where: { id: { in: [member, teammate] } } });
      });
    }
  });
});
