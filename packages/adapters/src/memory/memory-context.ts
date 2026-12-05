import type { AdapterContext, MemorySnapshot, MemoryStore } from "@rakazo/adapter-kit";
import type { MemoryPromptBudget } from "@rakazo/contracts";
import { MEMORY_ARCHIVE_PATH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { MemoryEntryStore } from "@rakazo/memory";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import {
  buildAgentMemoryPrompt,
  buildAgentMemoryPromptFromSnapshot,
} from "./memory-context.prompt.js";
import { latestEndedDate, splitEndedEntries, userMemoryDate } from "./memory-expiry.js";
import { appendMemoryFact } from "./memory-tools.js";

export interface LoadedAgentMemoryContext {
  text?: string | undefined;
  plan: MemoryPromptBudget;
  seenMemoryEntryIds: string[];
}

function hasMemoryEntryDelegate(prisma: unknown): prisma is PrismaClient {
  if (!prisma || typeof prisma !== "object") return false;
  const candidate = prisma as {
    memoryEntry?: { findMany?: unknown };
    memoryDocument?: { findMany?: unknown };
  };
  return (
    typeof candidate.memoryEntry?.findMany === "function" &&
    typeof candidate.memoryDocument?.findMany === "function"
  );
}

/**
 * Resolves the active `MemoryEntryStore` when explicitly wired or when a real Prisma
 * `memoryEntry` delegate is present, returning `undefined` for minimal unit-test mocks.
 */
export function resolveMemoryEntryStore(deps: {
  memoryEntries?: MemoryEntryStore;
  prisma?: unknown;
}): MemoryEntryStore | undefined {
  if (deps.memoryEntries) return deps.memoryEntries;
  return hasMemoryEntryDelegate(deps.prisma) ? new MemoryEntryStore(deps.prisma) : undefined;
}

/**
 * Renders the bot's and the Space's memory for a run and returns the rendered prompt text,
 * budget plan, and the `seenMemoryEntryIds` lock set for `remember` edits/removals.
 */
export async function loadAgentMemoryContextWithState(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  options: {
    today?: string;
    endedBefore?: string;
    now?: Date;
    maxBytes?: number;
    memoryEntries?: MemoryEntryStore;
    prisma?: PrismaClient;
  } = {},
): Promise<LoadedAgentMemoryContext> {
  const memoryEntries =
    options.memoryEntries ?? resolveMemoryEntryStore({ prisma: options.prisma });
  if (memoryEntries) {
    const now = options.now ?? new Date();
    const today =
      options.today ??
      (options.prisma
        ? await userMemoryDate(options.prisma, context.userId, now)
        : now.toISOString().slice(0, 10));
    const endedBefore = options.endedBefore ?? options.today ?? latestEndedDate(now);
    const snapshot = await memoryEntries.loadPromptState({
      spaceId: context.spaceId,
      botId,
      today,
      endedBefore,
      now,
    });
    return buildAgentMemoryPromptFromSnapshot(snapshot, options.maxBytes);
  }
  const stored = await readStoredMemory(memory, botId, context);
  const { today } = options;
  if (today) {
    await Promise.all([
      bestEffort(
        "archive ended memory entries",
        archiveEndedEntries(memory, { scope: "bot", botId }, stored.bot, today, context),
      ),
      bestEffort(
        "archive ended shared memory entries",
        archiveEndedEntries(memory, { scope: "user" }, stored.user, today, context),
      ),
    ]);
  }
  const { text, plan } = buildAgentMemoryPrompt(
    promptDocuments(stored, options.today),
    options.maxBytes,
  );
  return { text, plan, seenMemoryEntryIds: [] };
}

/**
 * Renders the bot's and the Space's memory for a run, first moving entries whose end date has
 * passed to each one's archive.
 */
export async function loadAgentMemoryContext(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  options: {
    today?: string;
    endedBefore?: string;
    now?: Date;
    maxBytes?: number;
    memoryEntries?: MemoryEntryStore;
    prisma?: PrismaClient;
  } = {},
): Promise<string | undefined> {
  return (await loadAgentMemoryContextWithState(memory, botId, context, options)).text;
}

/**
 * The bot's own memory plus the Space's shared memory, in the shape the prompt builder reads.
 * Archives are never shown, and with `today` neither are entries that ended before it.
 */
export async function readAgentMemory(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  today?: string,
): Promise<MemoryPromptDocument[]> {
  return promptDocuments(await readStoredMemory(memory, botId, context), today);
}

type StoredDocument = MemorySnapshot["documents"][number];
type StoredMemory = { bot: StoredDocument[]; user: StoredDocument[] };

async function readStoredMemory(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
): Promise<StoredMemory> {
  const [bot, user] = await Promise.all([
    memory.read({ scope: "bot", botId }, context),
    memory.read({ scope: "user" }, context),
  ]);
  return { bot: bot.documents, user: user.documents };
}

function promptDocuments(stored: StoredMemory, today?: string): MemoryPromptDocument[] {
  const shown = (documents: StoredDocument[], scope: MemoryPromptDocument["scope"]) =>
    documents
      .filter((document) => document.path !== MEMORY_ARCHIVE_PATH)
      .map((document) => ({
        ...document,
        scope,
        content: today ? splitEndedEntries(document.content, today).current : document.content,
      }));
  return [...shown(stored.bot, "bot"), ...shown(stored.user, "user")];
}

/**
 * Appends ended entries to the archive before taking them out of their documents, so a failure
 * between the saves repeats the move next run instead of losing them; the archive keeps one copy.
 */
async function archiveEndedEntries(
  memory: MemoryStore,
  owner: { scope: "bot"; botId: string } | { scope: "user" },
  documents: StoredDocument[],
  today: string,
  context: AdapterContext,
): Promise<void> {
  const moves = documents
    .filter((document) => document.path !== MEMORY_ARCHIVE_PATH)
    .map((document) => ({ document, ...splitEndedEntries(document.content, today) }))
    .filter((move) => move.ended.length);
  if (!moves.length) return;
  const archive = documents.find((document) => document.path === MEMORY_ARCHIVE_PATH);
  await memory.commit(
    {
      ...owner,
      path: MEMORY_ARCHIVE_PATH,
      content: moves.flatMap((move) => move.ended).reduce(appendMemoryFact, archive?.content ?? ""),
      expectedRevision: archive?.revision ?? 0,
    },
    context,
  );
  for (const { document, current } of moves) {
    await memory.commit(
      {
        ...owner,
        path: document.path,
        content: current,
        expectedRevision: document.revision,
      },
      context,
    );
  }
}
