import type { AdapterContext, ArtifactStore, SecretStore } from "@rakazo/adapter-kit";
import { openVaultValue } from "@rakazo/adapters";
import type { ContentKeyRing, Pool, PrismaClient } from "@rakazo/db";
import { contentEncryptionStatus } from "@rakazo/db";
import { readCatalog, resolveScope, selectRows } from "./transfer-selection.js";

const SAMPLE = 20;

type VerifyReport = {
  rows: Record<string, number>;
  opened: Record<string, number>;
  failures: string[];
  status: string[];
};

/**
 * Opens a sample of what moved with this install's keys (chats, memory, secrets, vault items and
 * stored files) and counts the rows of each table, as the source counted them.
 */
export async function verifyTransfer(input: {
  pool: Pool;
  prisma: PrismaClient;
  contentKeys: ContentKeyRing;
  secrets: SecretStore;
  artifacts: ArtifactStore | undefined;
  spaceIds: string[];
  signal: AbortSignal;
}): Promise<VerifyReport> {
  const rows: Record<string, number> = {};
  const client = await input.pool.connect();
  let scope: Awaited<ReturnType<typeof resolveScope>>;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const catalog = await readCatalog(client);
    scope = await resolveScope(client, input.spaceIds);
    for await (const batch of selectRows(client, catalog, scope))
      rows[batch.table.name] = (rows[batch.table.name] ?? 0) + batch.rows.length;
    await client.query("COMMIT");
  } finally {
    client.release();
  }

  const { prisma } = input;
  const opened: Record<string, number> = {};
  const failures: string[] = [];
  const check = async (name: string, read: () => Promise<number>) => {
    try {
      opened[name] = await read();
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.name : "Error"}`);
    }
  };
  const inSpaces = { spaceId: { in: scope.spaceIds } };
  await check("space keys", async () => {
    let count = 0;
    for (const spaceId of scope.spaceIds) count += (await input.contentKeys.all(spaceId)).length;
    return count;
  });
  await check(
    "messages",
    async () =>
      (
        await prisma.message.findMany({
          where: { thread: inSpaces },
          take: SAMPLE,
          select: { blocks: true, toolHistory: true },
        })
      ).length,
  );
  await check(
    "team chat",
    async () =>
      (
        await prisma.externalMessage.findMany({
          where: { externalConversation: inSpaces },
          take: SAMPLE,
          select: {
            externalConversation: { select: { id: true } },
            content: true,
            batchContext: true,
            engagementReason: true,
            voiceTranscripts: true,
          },
        })
      ).length,
  );
  await check(
    "events",
    async () =>
      (await prisma.event.findMany({ where: inSpaces, take: SAMPLE, select: { payload: true } }))
        .length,
  );
  await check(
    "chat summaries",
    async () =>
      (
        await prisma.thread.findMany({
          where: { ...inSpaces, historyCompactionSummary: { not: null } },
          take: SAMPLE,
          select: { historyCompactionSummary: true },
        })
      ).length,
  );
  await check(
    "memory",
    async () =>
      (
        await prisma.memoryDocument.findMany({
          where: inSpaces,
          take: SAMPLE,
          select: { content: true },
        })
      ).length,
  );
  await check(
    "private memory",
    async () =>
      (
        await prisma.memberMemoryDocument.findMany({
          where: inSpaces,
          take: SAMPLE,
          select: { content: true },
        })
      ).length,
  );
  await check(
    "tasks",
    async () =>
      (await prisma.task.findMany({ where: inSpaces, take: SAMPLE, select: { prompt: true } }))
        .length,
  );
  await check(
    "bot email",
    async () =>
      (
        await prisma.botEmailMessage.findMany({
          where: inSpaces,
          take: SAMPLE,
          select: { subject: true, text: true },
        })
      ).length,
  );
  await check("secrets", async () => {
    const secrets = await prisma.secret.findMany({
      where: {
        OR: [
          inSpaces,
          { organizationId: { in: scope.organizationIds } },
          { userId: { in: scope.userIds }, spaceId: null, organizationId: null },
        ],
      },
      take: SAMPLE,
      select: { id: true, ciphertext: true },
    });
    for (const secret of secrets)
      await input.secrets.load(secret.ciphertext, { recordId: secret.id, signal: input.signal });
    return secrets.length;
  });
  await check("vault items", async () => {
    const items = await prisma.vaultCredential.findMany({
      where: { OR: [inSpaces, { spaceId: null, userId: { in: scope.userIds } }] },
      take: SAMPLE,
      select: { id: true, userId: true, spaceId: true, ciphertext: true },
    });
    for (const item of items) await openVaultValue(prisma, input.secrets, item, input.signal);
    return items.length;
  });
  await check("stored files", async () => {
    const files = await prisma.artifact.findMany({
      where: { ...inSpaces, storageKey: { startsWith: "object:" } },
      take: 5,
      select: { storageKey: true, spaceId: true, userId: true },
    });
    if (files.length && !input.artifacts) throw new Error("ObjectStorageNotConfigured");
    for (const file of files) {
      const context: AdapterContext = {
        operationId: "space-transfer.verify",
        traceId: "space-transfer.verify",
        spaceId: file.spaceId,
        userId: file.userId,
        signal: input.signal,
      };
      await input.artifacts!.get(file.storageKey, context);
    }
    return files.length;
  });

  const status: string[] = [];
  const encryption = await contentEncryptionStatus(prisma);
  for (const table of encryption.tables)
    status.push(`${table.table}: ${table.plaintext} of ${table.rows} in plaintext`);
  for (const [masterKeyId, count] of Object.entries(encryption.masterKeys))
    status.push(`space keys under master key ${masterKeyId}: ${count}`);
  const unreadable = await input.contentKeys.unreadableMasterKeys();
  if (unreadable.length)
    failures.push(`master keys this install cannot use: ${unreadable.join(", ")}`);
  return { rows, opened, failures, status };
}

/** Rows per table on this install, beside the source's counts when the bundle carried them. */
export function formatCounts(destination: Record<string, number>, source?: Record<string, number>) {
  const tables = [...new Set([...Object.keys(source ?? {}), ...Object.keys(destination)])].sort();
  const width = Math.max(...tables.map((table) => table.length), 5);
  const lines = tables.map((table) => {
    const to = Object.hasOwn(destination, table) ? (destination[table] ?? 0) : 0;
    const here = String(to).padStart(11);
    if (!source) return `${table.padEnd(width)}  ${here}`;
    const from = Object.hasOwn(source, table) ? (source[table] ?? 0) : 0;
    const mismatch = from === to ? "" : "  MISMATCH";
    return `${table.padEnd(width)}  ${String(from).padStart(7)}  ${here}${mismatch}`;
  });
  const heading = source
    ? `${"table".padEnd(width)}   source  destination`
    : `${"table".padEnd(width)}         rows`;
  return `${heading}\n${lines.join("\n")}\n`;
}
