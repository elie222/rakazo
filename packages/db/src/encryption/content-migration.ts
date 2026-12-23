import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import {
  ContentDecryptionError,
  ciphertextKeyId,
  decryptText,
  isCiphertext,
  jsonKeyIds,
  jsonNeedsSealing,
} from "./content-crypto.js";
import { contentEncryptionOf, ENCRYPTED_MODELS } from "./content-encryption.js";
import type { ContentKeyRing } from "./content-keys.js";
import { OUTBOUND_KEY_SCOPE, OUTBOUND_OWNER_SQL } from "./content-keys.js";

/**
 * - encrypt: seal plaintext rows (the rollout migration).
 * - reencrypt: also rewrite rows sealed under an older data key version.
 * - decrypt: write plaintext back, for rolling back to a release without encryption.
 */
export type ContentMigrationMode = "encrypt" | "reencrypt" | "decrypt";

interface TableSpec {
  model: keyof typeof ENCRYPTED_MODELS;
  delegate:
    | "message"
    | "event"
    | "memoryDocument"
    | "memoryRevision"
    | "memberMemoryDocument"
    | "memberMemoryRevision"
    | "memorySuggestion"
    | "thread"
    | "botEmailMessage"
    | "meetingSession"
    | "phoneCall"
    | "nativeCalendarRequest"
    | "boardSuggestion"
    | "routineItem"
    | "pageReaderState"
    | "collectionRecord"
    | "messagingOutbound"
    | "task"
    | "externalMessage";
  /** Scans return them in this order as `values`. */
  columns: string[];
  json: boolean;
  /** Preserve @updatedAt so a migration does not reorder recently edited documents. */
  updatedAt?: boolean;
  scan: (cursor: string, limit: number) => Prisma.Sql;
  writePlaintext: (id: string, row: Record<string, unknown>) => Prisma.Sql;
}

interface ScannedRow {
  id: string;
  values: unknown[];
  spaceId: string | null;
  owner: string;
  tokens?: boolean;
}

const TABLES: TableSpec[] = [
  {
    model: "MessagingOutbound",
    delegate: "messagingOutbound",
    columns: ["body"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(body) AS values, ${OUTBOUND_KEY_SCOPE}::text AS "spaceId",
        ${Prisma.raw(OUTBOUND_OWNER_SQL)} AS owner
      FROM messaging_outbound WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE messaging_outbound SET body = ${row.body as string} WHERE id = ${id}`,
  },
  {
    model: "BoardSuggestion",
    delegate: "boardSuggestion",
    columns: ["proposal"],
    json: true,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(proposal) AS values, "spaceId", "userId" AS owner
      FROM board_suggestions WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE board_suggestions SET proposal = ${JSON.stringify(row.proposal)}::jsonb WHERE id = ${id}`,
  },
  {
    model: "RoutineItem",
    delegate: "routineItem",
    columns: ["itemKey"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("itemKey") AS values, "spaceId", "routineId" AS owner
      FROM routine_items WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE routine_items SET "itemKey" = ${row.itemKey as string} WHERE id = ${id}`,
  },
  {
    model: "NativeCalendarRequest",
    delegate: "nativeCalendarRequest",
    columns: ["operation", "result"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(operation, result) AS values, "spaceId", "userId" AS owner
      FROM native_calendar_requests WHERE id > ${cursor} AND (operation IS NOT NULL OR result IS NOT NULL)
      ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE native_calendar_requests SET operation = ${row.operation == null ? null : JSON.stringify(row.operation)}::jsonb,
        result = ${row.result == null ? null : JSON.stringify(row.result)}::jsonb WHERE id = ${id}`,
  },
  {
    model: "PageReaderState",
    delegate: "pageReaderState",
    columns: ["values"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("values") AS values, "spaceId", "userId" AS owner
      FROM page_reader_states WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE page_reader_states SET "values" = ${JSON.stringify(row.values)}::jsonb WHERE id = ${id}`,
  },
  {
    model: "CollectionRecord",
    delegate: "collectionRecord",
    columns: ["values"],
    json: true,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("values") AS values, "spaceId", "collectionId" AS owner,
        "searchTokens" IS NOT NULL AS tokens
      FROM collection_records WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE collection_records SET "values" = ${JSON.stringify(row.values)}::jsonb,
        "searchTokens" = ARRAY[]::INTEGER[] WHERE id = ${id}`,
  },
  {
    model: "MeetingSession",
    delegate: "meetingSession",
    columns: ["meetingUrl", "transcript", "attendees"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("meetingUrl", transcript, attendees) AS values, "spaceId",
        "userId" AS owner
      FROM meeting_sessions WHERE id > ${cursor}
        AND ("meetingUrl" IS NOT NULL OR transcript IS NOT NULL OR attendees IS NOT NULL)
      ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE meeting_sessions SET "meetingUrl" = ${row.meetingUrl as string | null},
        transcript = ${typeof row.transcript === "string" ? row.transcript : null},
        attendees = ${typeof row.attendees === "string" ? row.attendees : null} WHERE id = ${id}`,
  },
  {
    model: "PhoneCall",
    delegate: "phoneCall",
    columns: ["toNumber", "toLabel", "goal", "outcome"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("toNumber", "toLabel", goal, outcome) AS values,
        "spaceId", "userId" AS owner
      FROM phone_calls WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE phone_calls SET "toNumber" = ${row.toNumber as string},
        "toLabel" = ${row.toLabel as string}, goal = ${row.goal as string},
        outcome = ${row.outcome as string | null} WHERE id = ${id}`,
  },
  {
    model: "PhoneCall",
    delegate: "phoneCall",
    columns: ["facts", "transcript"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(facts, transcript) AS values, "spaceId", "userId" AS owner
      FROM phone_calls WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE phone_calls SET facts = ${JSON.stringify(row.facts)}::jsonb,
        transcript = ${JSON.stringify(row.transcript)}::jsonb WHERE id = ${id}`,
  },
  {
    model: "Message",
    delegate: "message",
    // Written together, so the search tokens cover both.
    columns: ["blocks", "replyQuotes"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT m.id, CASE WHEN m."replyQuotes" IS NULL THEN jsonb_build_array(m.blocks)
          ELSE jsonb_build_array(m.blocks, m."replyQuotes") END AS values,
        t."spaceId", m."threadId" AS owner, m."searchTokens" IS NOT NULL AS tokens
      FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE m.id > ${cursor} ORDER BY m.id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE messages SET blocks = ${JSON.stringify(row.blocks)}::jsonb,
        "replyQuotes" = ${row.replyQuotes == null ? null : JSON.stringify(row.replyQuotes)}::jsonb,
        "searchTokens" = NULL WHERE id = ${id}`,
  },
  {
    // A reply's kept tool calls: scalar ciphertext beside the blocks, never search-indexed.
    model: "Message",
    delegate: "message",
    columns: ["toolHistory"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT m.id, jsonb_build_array(m."toolHistory") AS values, t."spaceId", m."threadId" AS owner
      FROM messages m JOIN threads t ON t.id = m."threadId"
      WHERE m.id > ${cursor} AND m."toolHistory" IS NOT NULL ORDER BY m.id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE messages SET "toolHistory" = ${row.toolHistory as string} WHERE id = ${id}`,
  },
  {
    model: "Event",
    delegate: "event",
    columns: ["payload"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(payload) AS values, "spaceId", "threadId" AS owner FROM events
      WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE events SET payload = ${JSON.stringify(row.payload)}::jsonb WHERE id = ${id}`,
  },
  {
    model: "MemoryDocument",
    delegate: "memoryDocument",
    columns: ["content"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(content) AS values, "spaceId", "userId" AS owner FROM memory_documents
      WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE memory_documents SET content = ${row.content as string} WHERE id = ${id}`,
  },
  {
    model: "MemoryRevision",
    delegate: "memoryRevision",
    columns: ["content"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT r.id, jsonb_build_array(r.content) AS values, d."spaceId", r."documentId" AS owner
      FROM memory_revisions r JOIN memory_documents d ON d.id = r."documentId"
      WHERE r.id > ${cursor} ORDER BY r.id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE memory_revisions SET content = ${row.content as string} WHERE id = ${id}`,
  },
  {
    model: "MemberMemoryDocument",
    delegate: "memberMemoryDocument",
    columns: ["content"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(content) AS values, "spaceId", "botId" AS owner FROM member_memory_documents
      WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE member_memory_documents SET content = ${row.content as string} WHERE id = ${id}`,
  },
  {
    model: "MemberMemoryRevision",
    delegate: "memberMemoryRevision",
    columns: ["content"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT r.id, jsonb_build_array(r.content) AS values, d."spaceId", r."documentId" AS owner
      FROM member_memory_revisions r JOIN member_memory_documents d ON d.id = r."documentId"
      WHERE r.id > ${cursor} ORDER BY r.id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE member_memory_revisions SET content = ${row.content as string} WHERE id = ${id}`,
  },
  {
    model: "MemorySuggestion",
    delegate: "memorySuggestion",
    columns: ["content"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(content) AS values, "spaceId", "botId" AS owner FROM memory_suggestions
      WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE memory_suggestions SET content = ${row.content as string} WHERE id = ${id}`,
  },
  {
    model: "Thread",
    delegate: "thread",
    columns: ["historyCompactionSummary"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("historyCompactionSummary") AS values, "spaceId", "userId" AS owner FROM threads
      WHERE id > ${cursor} AND "historyCompactionSummary" IS NOT NULL ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE threads SET "historyCompactionSummary" = ${row.historyCompactionSummary as string} WHERE id = ${id}`,
  },
  {
    model: "Task",
    delegate: "task",
    columns: ["prompt", "routineScript", "codeModeActivity"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array(prompt, "routineScript", "codeModeActivity") AS values, "spaceId", "threadId" AS owner FROM tasks
      WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE tasks SET prompt = ${row.prompt as string}, "routineScript" = ${row.routineScript as string | null}, "codeModeActivity" = ${row.codeModeActivity as string | null} WHERE id = ${id}`,
  },
  {
    model: "ExternalMessage",
    delegate: "externalMessage",
    columns: ["content", "batchContext", "engagementReason"],
    json: false,
    updatedAt: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT m.id, jsonb_build_array(m.content, m."batchContext", m."engagementReason") AS values,
        c."spaceId", m."externalConversationId" AS owner
      FROM external_messages m JOIN external_conversations c ON c.id = m."externalConversationId"
      WHERE m.id > ${cursor} ORDER BY m.id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE external_messages SET content = ${row.content as string},
        "batchContext" = ${row.batchContext as string | null},
        "engagementReason" = ${row.engagementReason as string | null} WHERE id = ${id}`,
  },
  {
    model: "ExternalMessage",
    delegate: "externalMessage",
    updatedAt: true,
    columns: ["voiceTranscripts"],
    json: true,
    scan: (cursor, limit) => Prisma.sql`
      SELECT m.id, jsonb_build_array(m."voiceTranscripts") AS values, c."spaceId",
        m."externalConversationId" AS owner
      FROM external_messages m JOIN external_conversations c ON c.id = m."externalConversationId"
      WHERE m.id > ${cursor} AND m."voiceTranscripts" IS NOT NULL ORDER BY m.id LIMIT ${limit}`,
    writePlaintext: (id, row) => Prisma.sql`
      UPDATE external_messages SET "voiceTranscripts" = ${JSON.stringify(row.voiceTranscripts)}::jsonb
      WHERE id = ${id}`,
  },
  {
    model: "BotEmailMessage",
    delegate: "botEmailMessage",
    columns: ["fromAddress", "fromName", "subject", "text"],
    json: false,
    scan: (cursor, limit) => Prisma.sql`
      SELECT id, jsonb_build_array("fromAddress", "fromName", subject, text) AS values,
        "spaceId", "botId" AS owner, "searchTokens" IS NOT NULL AS tokens
      FROM bot_email_messages WHERE id > ${cursor} ORDER BY id LIMIT ${limit}`,
    writePlaintext: (id, row) =>
      Prisma.sql`UPDATE bot_email_messages SET "fromAddress" = ${row.fromAddress as string},
        "fromName" = ${row.fromName as string}, subject = ${row.subject as string},
        text = ${row.text as string}, "searchTokens" = NULL WHERE id = ${id}`,
  },
];

function keyIds(table: TableSpec, values: unknown[]): string[] {
  return values.flatMap((value) => {
    if (table.json) return jsonKeyIds(value);
    const id = ciphertextKeyId(value);
    return id ? [id] : [];
  });
}

function isMessagingText(table: TableSpec): boolean {
  return table.model === "MessagingOutbound" || (table.model === "ExternalMessage" && !table.json);
}

async function needsWork(
  table: TableSpec,
  row: ScannedRow,
  mode: ContentMigrationMode,
  ring: ContentKeyRing,
): Promise<boolean> {
  const ids = keyIds(table, row.values);
  // Authenticate every sealed messaging field, even in a mixed plaintext row.
  if (isMessagingText(table)) {
    for (const [index, value] of row.values.entries()) {
      const id = ciphertextKeyId(value);
      if (!id) continue;
      const key = await ring.byId(id);
      if (key.spaceId !== row.spaceId) throw new ContentDecryptionError();
      decryptText(
        key,
        {
          table: ENCRYPTED_MODELS[table.model]!.table,
          column: table.columns[index]!,
          rowId: row.id,
          owner: row.owner,
        },
        value as string,
      );
    }
  }
  if (mode === "decrypt") return ids.length > 0 || row.tokens === true;
  // An empty column has nothing to seal; rewrite() skips it as well.
  const plaintext = row.values.some(
    (value) => value != null && (table.json ? jsonNeedsSealing(value) : !isCiphertext(value)),
  );
  if (plaintext || row.tokens === false) return true;
  if (mode !== "reencrypt" || !row.spaceId) return false;
  const current = await ring.current(row.spaceId);
  return ids.some((id) => id !== current.id);
}

export interface ContentMigrationProgress {
  table: string;
  scanned: number;
  updated: number;
}

/**
 * Walks each encrypted table by id in batches. Rows that need work are locked,
 * re-read through the encrypting client and rewritten in one transaction, so a
 * concurrent application write is never overwritten with stale content. Safe to
 * interrupt and rerun: finished rows are skipped.
 */
export async function migrateContent(
  prisma: PrismaClient,
  options: {
    mode: ContentMigrationMode;
    batchSize?: number;
    dryRun?: boolean;
    signal?: AbortSignal;
    report?: (progress: ContentMigrationProgress) => void;
  },
): Promise<ContentMigrationProgress[]> {
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) throw new Error("Content migration needs an encrypting database client");
  const batchSize = options.batchSize ?? 200;
  const results: ContentMigrationProgress[] = [];
  for (const table of TABLES) {
    if (isMessagingText(table)) {
      if (options.mode === "encrypt" && !options.dryRun)
        await encryption.ring.current(OUTBOUND_KEY_SCOPE, options.signal);
      if (options.mode === "reencrypt" && !(await encryption.ring.all(OUTBOUND_KEY_SCOPE)).length)
        continue;
    }
    const progress = { table: ENCRYPTED_MODELS[table.model]!.table, scanned: 0, updated: 0 };
    let cursor = "";
    while (true) {
      options.signal?.throwIfAborted();
      const batch = await prisma.$queryRaw<ScannedRow[]>(table.scan(cursor, batchSize));
      if (!batch.length) break;
      cursor = batch.at(-1)!.id;
      progress.scanned += batch.length;
      const ids: string[] = [];
      for (const row of batch) {
        if (row.spaceId)
          encryption.ring.remember(ENCRYPTED_MODELS[table.model]!.table, row.id, {
            spaceId: row.spaceId,
            owner: row.owner,
          });
        if (await needsWork(table, row, options.mode, encryption.ring)) ids.push(row.id);
      }
      if (ids.length && !options.dryRun) await rewrite(prisma, table, ids, options.mode);
      progress.updated += ids.length;
      options.report?.({ ...progress });
      if (batch.length < batchSize) break;
    }
    results.push(progress);
  }
  return results;
}

async function rewrite(
  prisma: PrismaClient,
  table: TableSpec,
  ids: string[],
  mode: ContentMigrationMode,
) {
  const name = ENCRYPTED_MODELS[table.model]!.table;
  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM ${Prisma.raw(`"${name}"`)} WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
      );
      const delegate = Reflect.get(tx, table.delegate);
      const rows = (await Reflect.apply(delegate.findMany, delegate, [
        {
          where: { id: { in: ids } },
          select: {
            id: true,
            ...Object.fromEntries(table.columns.map((column) => [column, true])),
            ...(table.updatedAt ? { updatedAt: true } : {}),
            // Load the owning spaces together when opening a batch across conversations.
            ...(table.model === "ExternalMessage"
              ? { externalConversation: { select: { id: true } } }
              : {}),
          },
        },
      ])) as Array<Record<string, unknown> & { id: string }>;
      for (const row of rows) {
        const columns = table.columns.filter((column) => row[column] != null);
        if (!columns.length) continue;
        if (mode === "decrypt") {
          // Decrypted text that looks like ciphertext would read as a value under a missing key.
          const plain = Object.fromEntries(
            Object.entries(row).map(([column, value]) => [
              column,
              typeof value === "string" && ciphertextKeyId(value) ? `\u200b${value}` : value,
            ]),
          );
          await tx.$executeRaw(table.writePlaintext(row.id, { ...plain, id: row.id }));
          continue;
        }
        await Reflect.apply(delegate.update, delegate, [
          {
            where: { id: row.id },
            data: {
              ...Object.fromEntries(columns.map((column) => [column, row[column]])),
              ...(table.updatedAt ? { updatedAt: row.updatedAt } : {}),
            },
            select: { id: true },
          },
        ]);
      }
    },
    { timeout: 60_000 },
  );
}

/**
 * Re-wraps every space key under the provider's active master key. Each new
 * wrap is unwrapped and compared before it replaces the old one, and the
 * replacement is a compare-and-set, so a failure leaves the old wrap in place.
 */
export async function rewrapSpaceKeys(
  prisma: PrismaClient,
  ring: ContentKeyRing,
  options: { dryRun?: boolean; signal?: AbortSignal } = {},
): Promise<{ rewrapped: number; current: number }> {
  const active = ring.provider.activeKeyId();
  const counts = { rewrapped: 0, current: 0 };
  let cursor = "";
  while (true) {
    options.signal?.throwIfAborted();
    const batch = await prisma.spaceKey.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: "asc" },
      take: 200,
    });
    if (!batch.length) break;
    cursor = batch.at(-1)!.id;
    for (const record of batch) {
      if (record.masterKeyId === active) {
        counts.current += 1;
        continue;
      }
      const context = { spaceId: record.spaceId, version: record.version };
      const dataKey = await ring.provider.unwrap(record, context);
      const wrapped = await ring.provider.wrap(dataKey, context);
      const check = await ring.provider.unwrap(wrapped, context);
      if (!Buffer.from(check).equals(Buffer.from(dataKey)))
        throw new Error("Re-wrapped space key did not round-trip");
      if (!options.dryRun)
        await prisma.spaceKey.updateMany({
          where: { id: record.id, masterKeyId: record.masterKeyId, wrappedKey: record.wrappedKey },
          data: wrapped,
        });
      counts.rewrapped += 1;
    }
  }
  return counts;
}

/** Adds a new data key version to every space; older versions keep decrypting. */
export async function rotateSpaceDataKeys(
  prisma: PrismaClient,
  ring: ContentKeyRing,
  options: { signal?: AbortSignal } = {},
): Promise<number> {
  let cursor = "";
  let rotated = 0;
  if ((await ring.all(OUTBOUND_KEY_SCOPE)).length)
    await ring.rotate(OUTBOUND_KEY_SCOPE, options.signal);
  while (true) {
    options.signal?.throwIfAborted();
    const spaces = await prisma.space.findMany({
      where: { id: { gt: cursor } },
      orderBy: { id: "asc" },
      select: { id: true },
      take: 200,
    });
    if (!spaces.length) break;
    cursor = spaces.at(-1)!.id;
    for (const space of spaces) {
      await ring.rotate(space.id);
      rotated += 1;
    }
  }
  return rotated;
}

export interface ContentEncryptionStatus {
  table: string;
  rows: number;
  plaintext: number;
}

/** Row counts still waiting for `migrate`, per table. */
export async function contentEncryptionStatus(
  prisma: PrismaClient,
): Promise<{ tables: ContentEncryptionStatus[]; masterKeys: Record<string, number> }> {
  // Counting every row of a large table outlasts the app role's statement timeout.
  const tables = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET LOCAL statement_timeout = 0`;
      return tx.$queryRaw<Array<{ table: string; rows: bigint; plaintext: bigint }>>`
    SELECT 'messages' AS table, count(*) AS rows, count(*) FILTER (WHERE "searchTokens" IS NULL
      OR (cardinality("searchTokens") = 0 AND blocks <> '[]'::jsonb)
      OR (jsonb_typeof("replyQuotes") = 'array' AND jsonb_array_length("replyQuotes") > 0
        AND NOT jsonb_exists("replyQuotes"->0, '$sealed'))) AS plaintext FROM messages
    UNION ALL
    SELECT 'messages.toolHistory', count(*) FILTER (WHERE "toolHistory" IS NOT NULL),
      count(*) FILTER (WHERE "toolHistory" NOT LIKE 'rkz1:%') FROM messages
    UNION ALL
    SELECT 'events', count(*), count(*) FILTER (WHERE NOT CASE jsonb_typeof(payload)
      WHEN 'object' THEN jsonb_exists(payload, '$sealed')
      WHEN 'array' THEN jsonb_array_length(payload) = 0 OR jsonb_exists(payload->0, '$sealed')
      ELSE false END) FROM events
    UNION ALL
    SELECT 'memory_documents', count(*), count(*) FILTER (WHERE content NOT LIKE 'rkz1:%') FROM memory_documents
    UNION ALL
    SELECT 'memory_revisions', count(*), count(*) FILTER (WHERE content NOT LIKE 'rkz1:%') FROM memory_revisions
    UNION ALL
    SELECT 'member_memory_documents', count(*), count(*) FILTER (WHERE content NOT LIKE 'rkz1:%') FROM member_memory_documents
    UNION ALL
    SELECT 'member_memory_revisions', count(*), count(*) FILTER (WHERE content NOT LIKE 'rkz1:%') FROM member_memory_revisions
    UNION ALL
    SELECT 'memory_suggestions', count(*), count(*) FILTER (WHERE content NOT LIKE 'rkz1:%') FROM memory_suggestions
    UNION ALL
    SELECT 'threads', count(*) FILTER (WHERE "historyCompactionSummary" IS NOT NULL),
      count(*) FILTER (WHERE "historyCompactionSummary" NOT LIKE 'rkz1:%') FROM threads
    UNION ALL
    SELECT 'messaging_outbound', count(*), count(*) FILTER (WHERE body !~ '^rkz1:[^:]+:') FROM messaging_outbound
    UNION ALL
    SELECT 'tasks', count(*), count(*) FILTER (WHERE prompt NOT LIKE 'rkz1:%' OR "routineScript" NOT LIKE 'rkz1:%' OR "codeModeActivity" NOT LIKE 'rkz1:%') FROM tasks
    UNION ALL
    SELECT 'external_messages.content', count(*), count(*) FILTER (WHERE content !~ '^rkz1:[^:]+:'
      OR "batchContext" !~ '^rkz1:[^:]+:' OR "engagementReason" !~ '^rkz1:[^:]+:' ) FROM external_messages
    UNION ALL
    SELECT 'external_messages.voiceTranscripts', count(*) FILTER (WHERE "voiceTranscripts" IS NOT NULL),
      count(*) FILTER (WHERE jsonb_typeof("voiceTranscripts") = 'array'
        AND jsonb_array_length("voiceTranscripts") > 0
        AND NOT jsonb_exists("voiceTranscripts"->0, '$sealed'))
      FROM external_messages
    UNION ALL
    SELECT 'bot_email_messages', count(*), count(*) FILTER (WHERE NOT (text LIKE 'rkz1:%'
      AND subject LIKE 'rkz1:%' AND "fromAddress" LIKE 'rkz1:%' AND "fromName" LIKE 'rkz1:%'))
      FROM bot_email_messages
    UNION ALL
    SELECT 'meeting_sessions',
      count(*) FILTER (WHERE "meetingUrl" IS NOT NULL OR transcript IS NOT NULL OR attendees IS NOT NULL),
      count(*) FILTER (WHERE "meetingUrl" NOT LIKE 'rkz1:%' OR transcript NOT LIKE 'rkz1:%'
        OR attendees NOT LIKE 'rkz1:%')
      FROM meeting_sessions
    UNION ALL
    SELECT 'native_calendar_requests', count(*) FILTER (WHERE operation IS NOT NULL OR result IS NOT NULL),
      count(*) FILTER (WHERE NOT jsonb_exists(operation, '$sealed') OR NOT jsonb_exists(result, '$sealed'))
      FROM native_calendar_requests
    UNION ALL
    SELECT 'routine_items', count(*), count(*) FILTER (WHERE "itemKey" NOT LIKE 'rkz1:%') FROM routine_items
    UNION ALL
    SELECT 'page_reader_states', count(*), count(*) FILTER (WHERE jsonb_array_length("values") > 0
      AND NOT jsonb_exists("values"->0, '$sealed'))
      FROM page_reader_states
    UNION ALL
    SELECT 'collection_records', count(*), count(*) FILTER (WHERE NOT CASE jsonb_typeof("values")
      WHEN 'object' THEN jsonb_exists("values", '$sealed')
      WHEN 'array' THEN jsonb_array_length("values") = 0 OR jsonb_exists("values"->0, '$sealed')
      ELSE false END)
      FROM collection_records
    UNION ALL
    SELECT 'phone_calls', count(*), count(*) FILTER (WHERE "toNumber" NOT LIKE 'rkz1:%'
      OR "toLabel" NOT LIKE 'rkz1:%' OR goal NOT LIKE 'rkz1:%' OR outcome NOT LIKE 'rkz1:%'
      OR (jsonb_typeof(facts) = 'array' AND jsonb_array_length(facts) > 0
        AND NOT jsonb_exists(facts->0, '$sealed'))
      OR (jsonb_typeof(transcript) = 'array' AND jsonb_array_length(transcript) > 0
        AND NOT jsonb_exists(transcript->0, '$sealed')))
      FROM phone_calls
  `;
    },
    { timeout: 60 * 60_000 },
  );
  const keys = await prisma.spaceKey.groupBy({ by: ["masterKeyId"], _count: { _all: true } });
  return {
    tables: tables.map((row) => ({
      table: row.table,
      rows: Number(row.rows),
      plaintext: Number(row.plaintext),
    })),
    masterKeys: Object.fromEntries(keys.map((row) => [row.masterKeyId, row._count._all])),
  };
}
