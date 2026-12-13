import type { AdapterContext, MemorySnapshot, MemoryStore } from "@rakazo/adapter-kit";
import { MEMORY_ARCHIVE_PATH } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { MemoryPromptDocument } from "./memory-context.prompt.js";
import { buildAgentMemoryPrompt } from "./memory-context.prompt.js";
import { splitEndedEntries } from "./memory-expiry.js";
import { appendMemoryFact } from "./memory-tools.js";

/**
 * Reads the bot's and the Space's memory for a run's prompt, first moving entries whose end date has
 * passed to each one's archive. In a member's private chat their private memory comes first.
 */
export async function loadAgentMemory(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  options: { today?: string; maxBytes?: number; memberUserId?: string | null } = {},
): Promise<{ documents: MemoryPromptDocument[]; hasArchive: boolean }> {
  const memberUserId = options.memberUserId ?? undefined;
  const stored = await readStoredMemory(memory, botId, context, memberUserId);
  const { today } = options;
  let archivedNow = false;
  const markArchived = () => {
    archivedNow = true;
  };
  if (today) {
    await Promise.all([
      ...(memberUserId
        ? [
            bestEffort(
              "archive ended private memory entries",
              archiveEndedEntries(
                memory,
                { scope: "member", botId, memberUserId },
                stored.member,
                today,
                context,
                markArchived,
              ),
            ),
          ]
        : []),
      bestEffort(
        "archive ended memory entries",
        archiveEndedEntries(
          memory,
          { scope: "bot", botId },
          stored.bot,
          today,
          context,
          markArchived,
        ),
      ),
      bestEffort(
        "archive ended shared memory entries",
        archiveEndedEntries(memory, { scope: "user" }, stored.user, today, context, markArchived),
      ),
    ]);
  }
  const hasArchive =
    archivedNow ||
    [...stored.member, ...stored.bot, ...stored.user].some(
      (document) => document.path === MEMORY_ARCHIVE_PATH && document.content.trim().length > 0,
    );
  return { documents: promptDocuments(stored, options.today), hasArchive };
}

export async function loadAgentMemoryContext(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  options: { today?: string; maxBytes?: number; memberUserId?: string | null } = {},
): Promise<string | undefined> {
  const { documents } = await loadAgentMemory(memory, botId, context, options);
  return buildAgentMemoryPrompt(documents, options.maxBytes).text;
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
  memberUserId?: string,
): Promise<MemoryPromptDocument[]> {
  return promptDocuments(await readStoredMemory(memory, botId, context, memberUserId), today);
}

type StoredDocument = MemorySnapshot["documents"][number];
type StoredMemory = { member: StoredDocument[]; bot: StoredDocument[]; user: StoredDocument[] };

/** Private memory is read only for the member a verified private chat belongs to. */
async function readStoredMemory(
  memory: MemoryStore,
  botId: string,
  context: AdapterContext,
  memberUserId?: string,
): Promise<StoredMemory> {
  const [member, bot, user] = await Promise.all([
    memberUserId
      ? memory.read({ scope: "member", botId, memberUserId }, context)
      : { documents: [] },
    memory.read({ scope: "bot", botId }, context),
    memory.read({ scope: "user" }, context),
  ]);
  return { member: member.documents, bot: bot.documents, user: user.documents };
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
  return [
    ...shown(stored.member, "member"),
    ...shown(stored.bot, "bot"),
    ...shown(stored.user, "user"),
  ];
}

/**
 * Appends ended entries to the archive before taking them out of their documents, so a failure
 * between the saves repeats the move next run instead of losing them; the archive keeps one copy.
 */
async function archiveEndedEntries(
  memory: MemoryStore,
  owner:
    | { scope: "member"; botId: string; memberUserId: string }
    | { scope: "bot"; botId: string }
    | { scope: "user" },
  documents: StoredDocument[],
  today: string,
  context: AdapterContext,
  onArchived?: () => void,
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
  onArchived?.();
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
