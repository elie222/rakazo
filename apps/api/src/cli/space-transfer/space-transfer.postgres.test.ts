import { randomBytes, randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import type { ObjectStorage } from "@rakazo/adapter-kit";
import { EncryptedSecretStore, ObjectArtifactStore, openVaultValue } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  contentEncryptionOf,
  createDb,
  createPool,
  createSpaceForMember,
  encryptText,
  LocalKeyProvider,
  masterKeysFromEnv,
  OUTBOUND_KEY_SCOPE,
  runAsSystem,
  withLocalMasterKeys,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BundleEnd } from "./transfer-bundle.js";
import { deleteSource } from "./transfer-delete.js";
import { exportSpaces } from "./transfer-export.js";
import { danglingReferences, giveMembersAHome, importBundle } from "./transfer-import.js";
import type { DestinationKeys } from "./transfer-keys.js";
import { DestinationSeals, SealTranslator } from "./transfer-keys.js";
import { readCatalog } from "./transfer-selection.js";
import { verifyTransfer } from "./transfer-verify.js";

const ownerUrl =
  process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_MIGRATION_URL : undefined;
const sourceDb = ownerUrl && new URL(ownerUrl).pathname.slice(1);
// The destination is a second copy of the pristine migrated database these suites copy.
const template = sourceDb?.replace(/_[0-9a-f]{32}$/, "");
const dbTests = template && template !== sourceDb ? describe : describe.skip;

class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, Buffer>();
  async put(key: string, body: AsyncIterable<Uint8Array>) {
    const parts: Buffer[] = [];
    for await (const part of body) parts.push(Buffer.from(part));
    this.objects.set(key, Buffer.concat(parts));
  }
  async *get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error(`No object ${key}`);
    for (let offset = 0; offset < bytes.length; offset += 700_000)
      yield bytes.subarray(offset, offset + 700_000);
  }
  async *list(prefix: string) {
    for (const key of [...this.objects.keys()].sort())
      if (key.startsWith(prefix)) yield { key, lastModified: new Date(0) };
  }
  async delete(keys: readonly string[]) {
    for (const key of keys) this.objects.delete(key);
  }
}

const dangling = (pool: ReturnType<typeof createPool>) =>
  runAsSystem("check references", async () => {
    const client = await pool.connect();
    try {
      return await danglingReferences(client, await readCatalog(client));
    } finally {
      client.release();
    }
  });

const withDatabase = (url: string, name: string) => {
  const next = new URL(url);
  next.pathname = `/${name}`;
  return next.href;
};

const signal = new AbortController().signal;
const context = { operationId: "test", traceId: "test", spaceId: "", userId: "", signal };
const destinationKeys: DestinationKeys = {
  encryptionKey: `destination-${randomBytes(24).toString("hex")}`,
  masterKeys: `dest1:${randomBytes(32).toString("hex")}`,
};
const SECRET = "sk-transfer-test-credential-value";

dbTests("moving Spaces between installs", { timeout: 180_000 }, () => {
  const destinationName = `${template}_transfer_${randomUUID().replaceAll("-", "")}`;
  const sourceStorage = new MemoryStorage();
  const destinationStorage = new MemoryStorage();
  // The source's key manager: Spaces created since it was set up use it, older ones the local keys.
  const keyManager = new LocalKeyProvider([{ id: "key-manager", key: randomBytes(32) }]);
  let sourceSecrets: EncryptedSecretStore;
  let sourceKeys: ReturnType<typeof withLocalMasterKeys>;
  const destinationProvider = new LocalKeyProvider(
    masterKeysFromEnv({
      ENCRYPTION_KEY: destinationKeys.encryptionKey,
      ENCRYPTION_MASTER_KEYS: destinationKeys.masterKeys,
    }),
  );
  const calendarId = randomUUID();
  const serverId = randomUUID();
  const ids = {
    a: randomUUID(),
    b: randomUUID(),
    c: randomUUID(),
    d: randomUUID(),
    e: randomUUID(),
    f: randomUUID(),
  };
  const seeded = {} as {
    defaultSpace: string;
    team: string;
    organization: string;
    elsewhere: string;
    threadId: string;
    secretId: string;
    connectionSecretId: string;
    vaultSpace: string;
    vaultPersonal: string;
    artifactKey: string;
    homeKeys: string[];
    modelConnection: string;
    installation: string;
  };
  let legacy: ReturnType<typeof createDb>;
  let managed: ReturnType<typeof createDb>;
  let sourcePool: ReturnType<typeof createPool>;
  let destinationPool: ReturnType<typeof createPool>;
  let destination: ReturnType<typeof createDb>;
  let bundle: Buffer;
  let end: BundleEnd;

  const exportBundle = async (
    keys = destinationKeys,
    rehearsal = false,
    storage: ObjectStorage = sourceStorage,
  ) => {
    const parts: Buffer[] = [];
    const out = new Writable({
      write(chunk, _encoding, done) {
        parts.push(Buffer.from(chunk));
        done();
      },
    });
    await runAsSystem("test export", () =>
      exportSpaces({
        pool: sourcePool,
        spaceIds: [seeded.team, seeded.defaultSpace],
        seals: new SealTranslator(
          { secrets: sourceSecrets, spaceKeys: sourceKeys },
          new DestinationSeals(keys),
          signal,
        ),
        storage,
        dataDir: "/nonexistent",
        out,
        signal,
        rehearsal,
      }),
    );
    return Buffer.concat(parts);
  };
  const runImport = (keys: DestinationKeys, dryRun = false, from = bundle, rehearsal = false) =>
    runAsSystem("test import", () =>
      importBundle({
        pool: destinationPool,
        bundle: Readable.from([from]),
        seals: new DestinationSeals(keys),
        storage: destinationStorage,
        dryRun,
        rehearsal,
        log: () => undefined,
      }),
    );

  beforeAll(async () => {
    sourceSecrets = new EncryptedSecretStore(process.env.ENCRYPTION_KEY!);
    sourceKeys = withLocalMasterKeys(keyManager, new LocalKeyProvider(masterKeysFromEnv()));
    const sourceRuntimeUrl = process.env.DATABASE_URL!;
    const destinationOwnerUrl = withDatabase(ownerUrl!, destinationName);
    const destinationRuntimeUrl = withDatabase(sourceRuntimeUrl, destinationName);
    const admin = createPool(withDatabase(ownerUrl!, "postgres"));
    try {
      await admin.query(`CREATE DATABASE "${destinationName}" TEMPLATE "${template}"`);
      await admin.query(`ALTER DATABASE "${destinationName}" SET timezone TO 'UTC'`);
    } finally {
      await admin.end();
    }
    legacy = createDb(sourceRuntimeUrl);
    managed = createDb(sourceRuntimeUrl, { keyProvider: sourceKeys });
    sourcePool = createPool(ownerUrl!);
    destinationPool = createPool(destinationOwnerUrl);
    destination = createDb(destinationRuntimeUrl, { keyProvider: destinationProvider });
    // Like prod: a source that once held back a deferred migration, and a destination that never did.
    await sourcePool.query(
      'CREATE TABLE IF NOT EXISTS "_deferred_migrations" (name TEXT PRIMARY KEY, seen_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    await seed(asSystem(legacy.prisma), asSystem(managed.prisma));
    bundle = await exportBundle();
    end = JSON.parse(bundle.toString("utf8").trimEnd().split("\n").at(-1)!) as BundleEnd;
  });

  afterAll(async () => {
    for (const db of [legacy, managed, destination]) {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
    await sourcePool?.end();
    await destinationPool?.end();
    const admin = createPool(withDatabase(ownerUrl!, "postgres"));
    await admin.query(`DROP DATABASE IF EXISTS "${destinationName}" WITH (FORCE)`);
    await admin.end();
  });

  async function seed(old: PrismaClient, current: PrismaClient) {
    for (const [key, id] of Object.entries(ids))
      await old.user.create({ data: { id, name: `Person ${key}`, email: `${id}@example.test` } });
    // A's own organization predates the key manager; its second Space does not.
    seeded.defaultSpace = (await bootstrapUserSpace(old, { id: ids.a })).spaceId;
    seeded.elsewhere = (await bootstrapUserSpace(current, { id: ids.b })).spaceId;
    await bootstrapUserSpace(current, { id: ids.c });
    seeded.team = (
      await createSpaceForMember(current, {
        currentSpaceId: seeded.defaultSpace,
        userId: ids.a,
        name: "Team",
      })
    ).id;
    const { organizationId } = await old.space.findUniqueOrThrow({ where: { id: seeded.team } });
    seeded.organization = organizationId;
    await old.mcpServer.create({
      data: {
        id: serverId,
        organizationId,
        slug: "orders",
        name: "Orders",
        transport: "streamable_http",
        endpoint: "https://orders.example.test/mcp",
        organizationWide: false,
        organizationSpaces: { create: { spaceId: seeded.team } },
      },
    });
    await old.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: ids.b,
        role: "member",
        createdAt: new Date(),
      },
    });
    await old.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: ids.c,
        role: "guest",
        createdAt: new Date(),
      },
    });
    // F stays in the organization after leaving its last Space.
    await old.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: ids.f,
        role: "member",
        createdAt: new Date(),
      },
    });
    for (const userId of [ids.b, ids.c])
      await old.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId: seeded.team,
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(),
        },
      });

    const bot = await current.bot.create({
      data: { spaceId: seeded.team, userId: ids.a, name: "Helper", color: "blue" },
    });
    const owner = { spaceId: seeded.team, userId: ids.a };
    await current.proactiveSource.create({
      data: {
        ...owner,
        id: randomUUID(),
        botId: bot.id,
        sourceKey: "inbox",
        sealedSource: "source-only-binding",
        sealedState: "source-only-suggestions",
      },
    });
    await current.proactiveUsage.create({ data: { ...owner, day: "2026-01-01", reviews: 1 } });
    await current.botEmailMessage.create({
      data: {
        spaceId: seeded.team,
        botId: bot.id,
        key: "request",
        fromAddress: "sender@example.test",
        fromName: "Sender",
        verified: true,
        replyState: "candidate",
        to: ["helper@example.test"],
        cc: [],
        references: [],
        subject: "Delivery",
        text: "Can you confirm the time?",
      },
    });
    const thread = await current.thread.create({
      data: { spaceId: seeded.team, userId: ids.a, botId: bot.id },
    });
    seeded.threadId = thread.id;
    await contentEncryptionOf(old)!.ring.current(OUTBOUND_KEY_SCOPE);
    const conversation = await current.externalConversation.create({
      data: {
        provider: "example",
        workspaceId: "workspace",
        externalKey: "channel",
        conversationId: "channel",
        spaceId: seeded.team,
        userId: ids.a,
        botId: bot.id,
      },
    });
    await current.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: "event",
        senderId: "sender",
        senderName: "Sender",
        content: "private team discussion",
      },
    });
    await current.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        blocks: [{ type: "text", text: "the quarterly plan" }],
      },
    });
    // Someone who has since left the Space, named by a column without a foreign key.
    await current.message.create({
      data: {
        threadId: thread.id,
        seq: 2,
        role: "user",
        authorUserId: ids.e,
        blocks: [{ type: "text", text: "an earlier note" }],
      },
    });
    await old.spaceInvite.create({
      data: {
        spaceId: seeded.team,
        tokenHash: randomUUID(),
        createdByUserId: ids.a,
        expiresAt: new Date(Date.now() + 60_000),
        acceptedAt: new Date(),
        acceptedByUserId: ids.b,
      },
    });
    await old.billingAccount.create({
      data: { organizationId, customerId: `customer-${organizationId}` },
    });
    const task = await current.task.create({
      data: {
        spaceId: seeded.team,
        botId: bot.id,
        threadId: thread.id,
        userId: ids.a,
        prompt: "summarize",
        status: "completed",
      },
    });
    await current.run.create({
      data: {
        spaceId: seeded.team,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        userId: ids.a,
        status: "completed",
        trigger: "user",
      },
    });
    const other = await current.bot.create({
      data: { spaceId: seeded.elsewhere, userId: ids.b, name: "Other", color: "red" },
    });
    const elsewhere = await current.thread.create({
      data: { spaceId: seeded.elsewhere, userId: ids.b, botId: other.id },
    });
    await current.message.create({
      data: {
        threadId: elsewhere.id,
        seq: 1,
        role: "user",
        blocks: [{ type: "text", text: "stays put" }],
      },
    });

    const secret = await sourceSecrets.put(SECRET, context);
    seeded.secretId = secret.id;
    await old.secret.create({
      data: {
        id: secret.id,
        spaceId: seeded.team,
        userId: ids.a,
        kind: "api_key",
        ciphertext: secret.ref,
      },
    });
    // A connection in the Space may use a credential someone outside it saved.
    const connectionSecret = await sourceSecrets.put(`${SECRET}-connection`, context);
    seeded.connectionSecretId = connectionSecret.id;
    await old.secret.create({
      data: {
        id: connectionSecret.id,
        userId: ids.d,
        kind: "connection",
        ciphertext: connectionSecret.ref,
      },
    });
    await old.connection.create({
      data: {
        spaceId: seeded.team,
        userId: ids.a,
        provider: "example",
        connectorId: "example",
        displayName: "Example",
        status: "connected",
        secretId: connectionSecret.id,
        providerRef: "remote-account-1",
      },
    });
    const modelSecret = await sourceSecrets.put(`${SECRET}-model`, context, { ephemeral: true });
    seeded.modelConnection = (
      await old.organizationModelConnection.create({
        data: {
          organizationId,
          provider: "example",
          modelId: "m",
          label: "Model",
          secretId: modelSecret.id,
          ciphertext: modelSecret.ref,
        },
      })
    ).id;
    const account = await sourceSecrets.put("calendar-fixture", context, {
      recordId: `meeting-calendar:${calendarId}`,
    });
    await old.meetingCalendarConnection.create({
      data: {
        id: calendarId,
        spaceId: seeded.team,
        userId: ids.a,
        provider: "example",
        externalCalendarId: calendarId,
        accountCiphertext: account.ref,
      },
    });
    const scheduledFor = new Date(Date.now() + 86400000);
    const session = await old.meetingSession.create({
      data: {
        spaceId: seeded.team,
        botId: bot.id,
        userId: ids.a,
        provider: "example",
        platform: "zoom",
        status: "scheduled",
        scheduledFor,
        expiresAt: new Date(scheduledFor.getTime() + 3600000),
      },
    });
    await old.meetingCalendarBooking.create({
      data: {
        connectionId: calendarId,
        eventId: "upcoming",
        sessionId: session.id,
        startsAt: scheduledFor,
        linked: true,
        configDigest: "fixture",
      },
    });
    const wallet = await sourceSecrets.put(`${SECRET}-wallet`, context, {
      recordId: `payment-wallet:${ids.a}`,
    });
    await old.paymentWallet.create({
      data: { userId: ids.a, provider: "example", status: "connected", ciphertext: wallet.ref },
    });
    seeded.installation = randomUUID();
    const install = await sourceSecrets.put(`${SECRET}-install`, context, {
      recordId: seeded.installation,
    });
    await old.messagingInstallation.create({
      data: {
        id: seeded.installation,
        provider: "example",
        workspaceId: `workspace-${seeded.installation}`,
        workspaceName: "Example workspace",
        ciphertext: install.ref,
        spaceId: seeded.team,
        userId: ids.a,
        botId: bot.id,
      },
    });

    const ring = contentEncryptionOf(current)!.ring;
    seeded.vaultSpace = randomUUID();
    const vaultKey = await ring.current(`vault:${seeded.team}`);
    await old.vaultCredential.create({
      data: {
        id: seeded.vaultSpace,
        userId: ids.a,
        spaceId: seeded.team,
        name: "site",
        origin: "https://example.test",
        auth: "password",
        ciphertext: encryptText(
          vaultKey,
          {
            table: "vault_credentials",
            column: "ciphertext",
            rowId: seeded.vaultSpace,
            owner: ids.a,
          },
          `${SECRET}-vault`,
        ),
      },
    });
    seeded.vaultPersonal = randomUUID();
    const personal = await sourceSecrets.put(`${SECRET}-personal`, context, {
      recordId: seeded.vaultPersonal,
    });
    await old.vaultCredential.create({
      data: {
        id: seeded.vaultPersonal,
        userId: ids.a,
        name: "mail",
        origin: "https://mail.example.test",
        auth: "password",
        ciphertext: personal.ref,
      },
    });

    await old.account.create({
      data: {
        id: randomUUID(),
        accountId: ids.a,
        providerId: "credential",
        userId: ids.a,
        password: "salt:hash",
        accessToken: "sealed-by-auth-secret",
      },
    });
    await old.session.create({
      data: {
        id: randomUUID(),
        userId: ids.a,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const page = await old.page.create({
      data: { spaceId: seeded.team, userId: ids.a, title: "Notes" },
    });
    await old.pageComment.create({
      data: { pageId: page.id, authorId: ids.d, version: 1, section: "intro", body: "Looks good" },
    });

    const files = new ObjectArtifactStore(sourceStorage, ring);
    const stored = await files.put(
      { name: "report.txt", mimeType: "text/plain", bytes: Buffer.from("report body") },
      { ...context, spaceId: seeded.team, userId: ids.a },
    );
    seeded.artifactKey = stored.id;
    await old.artifact.create({
      data: {
        spaceId: seeded.team,
        userId: ids.a,
        name: "report.txt",
        mimeType: "text/plain",
        size: 11,
        hash: stored.hash,
        storageKey: stored.id,
      },
    });
    const storageId = randomBytes(16).toString("hex");
    await old.computer.create({
      data: {
        spaceId: seeded.team,
        userId: ids.a,
        kind: "example",
        providerRef: "vm-1",
        homeKey: `home-${storageId}`,
        scopeKey: `scope-${storageId}`,
        homeStorageId: storageId,
        homeStorageKey: "sealed-home-key",
        homeStorageRevision: "2",
        screenUrl: "https://screen.example.test/vm-1",
      },
    });
    seeded.homeKeys = [`homes/${storageId}/1`, `homes/${storageId}/2`];
    // Prod holds both: keys from before the key manager, under ENCRYPTION_KEY, and newer ones.
    const wrapping = await old.spaceKey.findMany({
      where: { spaceId: { in: [seeded.team, seeded.defaultSpace] } },
      select: { masterKeyId: true },
    });
    expect(new Set(wrapping.map((key) => key.masterKeyId))).toEqual(
      new Set(["env", "key-manager"]),
    );
    for (const [index, key] of seeded.homeKeys.entries())
      await sourceStorage.put(key, Readable.from([randomBytes(1_500_000 + index)]));
  }

  it("seals nothing in the bundle that the source's keys or plaintext could open", () => {
    const text = bundle.toString("utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(process.env.ENCRYPTION_KEY!);
    expect(text).not.toContain(destinationKeys.encryptionKey);
    expect(text).not.toContain("sealed-by-auth-secret");
    expect(text).not.toContain("the quarterly plan");
    expect(text).not.toContain("private team discussion");
    expect(text).not.toContain("source-only-binding");
    expect(text).not.toContain("source-only-suggestions");
  });

  it("refuses to export when the destination's storage is the source's", async () => {
    const storageMarker = `space-transfer/${randomUUID()}`;
    await sourceStorage.put(storageMarker, Readable.from([Buffer.from("destination")]));
    try {
      await expect(exportBundle({ ...destinationKeys, storageMarker })).rejects.toThrow(
        "share object storage",
      );
    } finally {
      await sourceStorage.delete([storageMarker]);
    }
  });

  describe("a rehearsal", () => {
    let practice: Buffer;
    let practiceEnd: BundleEnd;
    const working = `UPDATE runs SET status = $1 WHERE "spaceId" = $2`;

    beforeAll(async () => {
      await sourcePool.query(working, ["running", seeded.team]);
      try {
        practice = await exportBundle(destinationKeys, true);
      } finally {
        await sourcePool.query(working, ["completed", seeded.team]);
      }
      practiceEnd = JSON.parse(practice.toString("utf8").trimEnd().split("\n").at(-1)!);
    });

    it("is the only export allowed while runs are working", async () => {
      await sourcePool.query(working, ["running", seeded.team]);
      try {
        await expect(exportBundle()).rejects.toThrow("still working");
      } finally {
        await sourcePool.query(working, ["completed", seeded.team]);
      }
    });

    it("skips a stored file deleted after it was listed, and names it", async () => {
      const gone = seeded.homeKeys[0]!;
      let reading = false;
      // A working computer replaces this home version once the export has listed it.
      const live: ObjectStorage = {
        put: (key, body) => sourceStorage.put(key, body),
        delete: (keys) => sourceStorage.delete(keys),
        async *list(prefix) {
          for await (const object of sourceStorage.list(prefix))
            if (!reading || object.key !== gone) yield object;
        },
        get(key) {
          reading = true;
          return sourceStorage.get(key === gone ? `${gone}-replaced` : key);
        },
      };
      const skipped = await exportBundle(destinationKeys, true, live);
      const skippedEnd: BundleEnd = JSON.parse(
        skipped.toString("utf8").trimEnd().split("\n").at(-1)!,
      );
      expect(skippedEnd.objects).toBe(practiceEnd.objects - 1);
      expect(Object.values(skippedEnd.followUps).flat()).toContain(gone);
      // Outside a rehearsal the Spaces are paused, so a file missing at this point stops the export.
      reading = false;
      await expect(exportBundle(destinationKeys, false, live)).rejects.toThrow();
    });

    it("carries no receipt for delete-source", () => {
      expect(practiceEnd.receipt).toBeUndefined();
    });

    it("imports only with --rehearsal, which takes nothing else", async () => {
      await expect(runImport(destinationKeys, true, practice)).rejects.toThrow("rehearsal");
      await expect(runImport(destinationKeys, true, bundle, true)).rejects.toThrow(
        "takes only a bundle exported with --rehearsal",
      );
      expect((await runImport(destinationKeys, true, practice, true)).received).toEqual(
        practiceEnd.rows,
      );
    });

    it("lands paused, with computers detached from their machines", async () => {
      const name = `${destinationName}_practice`;
      const admin = createPool(withDatabase(ownerUrl!, "postgres"));
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
      const practicePool = createPool(withDatabase(ownerUrl!, name));
      try {
        await runAsSystem("practice import", () =>
          importBundle({
            pool: practicePool,
            bundle: Readable.from([practice]),
            seals: new DestinationSeals(destinationKeys),
            storage: new MemoryStorage(),
            dryRun: false,
            rehearsal: true,
            log: () => undefined,
          }),
        );
        const { rows } = await practicePool.query(
          `SELECT (SELECT count(*)::int FROM spaces WHERE id = ANY($1) AND "pausedAt" IS NULL) AS running,
                  (SELECT count(*)::int FROM computers WHERE "spaceId" = ANY($1) AND ("providerRef" IS NOT NULL OR "screenUrl" IS NOT NULL)) AS attached`,
          [[seeded.team, seeded.defaultSpace]],
        );
        expect(rows[0]).toEqual({ running: 0, attached: 0 });
      } finally {
        await practicePool.end();
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await admin.end();
      }
    });
  });

  it("refuses a bundle sealed for another install's keys", async () => {
    await expect(
      runImport({ encryptionKey: "another-install-key", masterKeys: "" }),
    ).rejects.toThrow("another install's ENCRYPTION_KEY");
  });

  it("checks a dry run without writing anything", async () => {
    const result = await runImport(destinationKeys, true);
    expect(result.committed).toBe(false);
    const { rows } = await destinationPool.query(
      `SELECT count(*)::int AS count FROM spaces WHERE id = $1`,
      [seeded.team],
    );
    expect(rows[0].count).toBe(0);
    expect(destinationStorage.objects.size).toBe(0);
  });

  it("imports the Spaces in one transaction that leaves no reference dangling", async () => {
    expect((await runImport(destinationKeys)).committed).toBe(true);
    expect(
      await asSystem(destination.prisma).organizationMcpServerSpace.count({
        where: { serverId, spaceId: seeded.team },
      }),
    ).toBe(1);
    expect(await dangling(destinationPool)).toEqual([]);
    expect(
      await asSystem(destination.prisma).space.count({ where: { id: seeded.elsewhere } }),
    ).toBe(0);
  });

  it("moves inbox mail without carrying over private review consent, state or limits", async () => {
    const prisma = asSystem(destination.prisma);
    const where = { spaceId: seeded.team };
    expect(await prisma.proactiveSource.count({ where })).toBe(0);
    expect(await prisma.proactiveUsage.count({ where })).toBe(0);
    const mail = await prisma.botEmailMessage.findFirstOrThrow({
      where: { ...where, key: "request" },
    });
    expect(mail).toMatchObject({ text: "Can you confirm the time?", replyState: null });
  });

  it("opens moved content with Space keys wrapped for the destination", async () => {
    const prisma = asSystem(destination.prisma);
    const message = await prisma.message.findFirstOrThrow({ where: { threadId: seeded.threadId } });
    expect(message.blocks).toEqual([{ type: "text", text: "the quarterly plan" }]);
    const memory = await prisma.memoryDocument.findFirstOrThrow({
      where: { spaceId: seeded.defaultSpace },
    });
    expect(memory.content).toContain("Space memory");
    const keys = await prisma.spaceKey.findMany({
      where: { spaceId: { in: [seeded.team, seeded.defaultSpace, `vault:${seeded.team}`] } },
    });
    expect(keys.length).toBeGreaterThanOrEqual(3);
    expect(new Set(keys.map((key) => key.masterKeyId))).toEqual(new Set(["dest1"]));
  });

  it("re-seals every credential for the destination's ENCRYPTION_KEY", async () => {
    const prisma = asSystem(destination.prisma);
    const store = new EncryptedSecretStore(destinationKeys.encryptionKey);
    const secret = await prisma.secret.findUniqueOrThrow({ where: { id: seeded.secretId } });
    expect(await store.load(secret.ciphertext, secret.id)).toBe(SECRET);
    const pulled = await prisma.secret.findUniqueOrThrow({
      where: { id: seeded.connectionSecretId },
    });
    expect(await store.load(pulled.ciphertext, pulled.id)).toBe(`${SECRET}-connection`);
    const model = await prisma.organizationModelConnection.findUniqueOrThrow({
      where: { id: seeded.modelConnection },
    });
    expect(await store.load(model.ciphertext, model.secretId)).toBe(`${SECRET}-model`);
    const calendar = await prisma.meetingCalendarConnection.findUniqueOrThrow({
      where: { id: calendarId },
    });
    expect(await store.load(calendar.accountCiphertext!, `meeting-calendar:${calendarId}`)).toBe(
      "calendar-fixture",
    );
    const booking = await prisma.meetingCalendarBooking.findFirstOrThrow({
      where: { connectionId: calendarId },
    });
    expect(booking.linked).toBe(false);
    const expiry = await destinationPool.query(
      "SELECT run_at FROM graphile_worker.jobs WHERE key = $1 AND task_identifier = 'meeting.work'",
      [`meeting:${booking.sessionId}:expire`],
    );
    expect(expiry.rows).toEqual([{ run_at: new Date(booking.startsAt.getTime() + 3600000) }]);
    const wallet = await prisma.paymentWallet.findFirstOrThrow({ where: { userId: ids.a } });
    expect(await store.load(wallet.ciphertext, `payment-wallet:${ids.a}`)).toBe(`${SECRET}-wallet`);
    const install = await prisma.messagingInstallation.findUniqueOrThrow({
      where: { id: seeded.installation },
    });
    expect(await store.load(install.ciphertext, install.id)).toBe(`${SECRET}-install`);
    for (const [id, value] of [
      [seeded.vaultSpace, `${SECRET}-vault`],
      [seeded.vaultPersonal, `${SECRET}-personal`],
    ] as const) {
      const item = await prisma.vaultCredential.findUniqueOrThrow({ where: { id } });
      expect(await openVaultValue(prisma, store, item)).toBe(value);
    }
  });

  it("copies chat files and computer homes byte for byte", async () => {
    const files = new ObjectArtifactStore(destinationStorage, destination.contentKeys);
    const bytes = await files.get(seeded.artifactKey, {
      ...context,
      spaceId: seeded.team,
      userId: ids.a,
    });
    expect(Buffer.from(bytes).toString()).toBe("report body");
    for (const key of seeded.homeKeys)
      expect(destinationStorage.objects.get(key)).toEqual(sourceStorage.objects.get(key));
  });

  it("keeps passwords but no sign-in that only the source can use", async () => {
    const prisma = asSystem(destination.prisma);
    const account = await prisma.account.findFirstOrThrow({ where: { userId: ids.a } });
    expect(account).toMatchObject({ password: "salt:hash", accessToken: null });
    expect(await prisma.session.count({ where: { userId: ids.a } })).toBe(0);
  });

  it("brings people the Spaces name, with sign-in only for members", async () => {
    const prisma = asSystem(destination.prisma);
    expect(await prisma.user.count({ where: { id: { in: [ids.d, ids.e] } } })).toBe(2);
    expect(await prisma.account.count({ where: { userId: ids.d } })).toBe(0);
    expect(
      await prisma.member.count({ where: { organizationId: seeded.organization, userId: ids.f } }),
    ).toBe(1);
  });

  it("gives members whose own organization stayed behind a personal one", async () => {
    const prisma = asSystem(destination.prisma);
    expect(
      (
        await runAsSystem("homes", () => giveMembersAHome(prisma, destinationPool, [seeded.team]))
      ).sort(),
    ).toEqual([ids.b, ids.c, ids.f].sort());
  });

  it("verifies the destination's counts against the source's", async () => {
    const report = await runAsSystem("verify", () =>
      verifyTransfer({
        pool: destinationPool,
        prisma: asSystem(destination.prisma),
        contentKeys: destination.contentKeys,
        secrets: new EncryptedSecretStore(destinationKeys.encryptionKey),
        artifacts: new ObjectArtifactStore(destinationStorage, destination.contentKeys),
        spaceIds: [seeded.team, seeded.defaultSpace],
        signal,
      }),
    );
    expect(report.failures).toEqual([]);
    expect(report.opened["team chat"]).toBe(1);
    expect(report.rows).toEqual(end.rows);
  });

  it("lists what still points at the source", () => {
    expect(end.followUps).toMatchObject({
      "Messaging installs: reinstall the app or move its event URL to the destination": [
        `example "Example workspace" (${seeded.installation})`,
      ],
    });
  });

  it("refuses to import the same Spaces twice", async () => {
    await expect(runImport(destinationKeys)).rejects.toThrow("already has a row this bundle adds");
  });

  it("deletes what moved from the source only with a current receipt, leaving providers alone", async () => {
    const remove = (receipt: string, confirm: boolean) =>
      runAsSystem("test delete", () =>
        deleteSource({
          pool: sourcePool,
          spaceIds: [seeded.team, seeded.defaultSpace],
          receipt,
          confirm,
          storage: sourceStorage,
          dataDir: "/nonexistent",
          log: () => undefined,
        }),
      );
    await expect(remove("0".repeat(64), true)).rejects.toThrow("changed since they were exported");
    const source = asSystem(legacy.prisma);
    // Members keep using the source for their other Spaces meanwhile.
    await source.account.updateMany({
      where: { userId: ids.a },
      data: { accessToken: "refreshed-after-export" },
    });
    // A credential that moves but that a connection staying behind still uses.
    const kept = await source.connection.create({
      data: {
        spaceId: seeded.elsewhere,
        userId: ids.b,
        provider: "example",
        connectorId: "example",
        displayName: "Kept",
        status: "connected",
        secretId: seeded.secretId,
      },
    });
    await expect(remove(end.receipt!, false)).rejects.toThrow("connections (secretId)");
    await source.connection.delete({ where: { id: kept.id } });
    const preview = await remove(end.receipt!, false);
    expect(preview.deleted).toBe(false);
    expect(preview.counts).toMatchObject({ space_invites: 1 });
    expect(await source.space.count({ where: { id: seeded.team } })).toBe(1);

    await remove(end.receipt!, true);
    expect(
      await source.space.count({ where: { id: { in: [seeded.team, seeded.defaultSpace] } } }),
    ).toBe(0);
    expect(await source.spaceInvite.count({ where: { spaceId: seeded.team } })).toBe(0);
    expect(
      await source.mcpServer.findUniqueOrThrow({
        where: { id: serverId },
        select: { organizationWide: true, organizationSpaces: true },
      }),
    ).toEqual({ organizationWide: false, organizationSpaces: [] });
    // Its billing record keeps the organization, with its members, on the source.
    expect(await source.organization.count({ where: { id: seeded.organization } })).toBe(1);
    expect(
      await source.billingAccount.count({ where: { organizationId: seeded.organization } }),
    ).toBe(1);
    expect(
      await source.organizationModelConnection.count({ where: { id: seeded.modelConnection } }),
    ).toBe(1);
    expect(end.followUps).toMatchObject({
      "Organizations `delete-source` keeps on the source, because its billing records name them": [
        seeded.organization,
      ],
    });
    expect(await source.space.count({ where: { id: seeded.elsewhere } })).toBe(1);
    expect(await source.user.count({ where: { id: { in: Object.values(ids) } } })).toBe(6);
    expect(await source.paymentWallet.count({ where: { userId: ids.a } })).toBe(1);
    expect(
      await source.spaceKey.count({
        where: { spaceId: { in: [seeded.team, `vault:${seeded.team}`] } },
      }),
    ).toBe(0);
    expect(
      [...sourceStorage.objects.keys()].filter(
        (key) => key.includes(seeded.team) || key.startsWith("homes/"),
      ),
    ).toEqual([]);
    expect(await dangling(sourcePool)).toEqual([]);
  });
});
