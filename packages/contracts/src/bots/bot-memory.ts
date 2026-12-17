import * as z from "zod";
import { Id, MemoryScope } from "../ids.js";

/** The heading seeded when a bot is created, before it has learned anything. */
export function initialBotMemory(name: string): string {
  return `# ${name}\n\n`;
}

export function isEmptyBotMemory(doc: Pick<MemoryDocument, "path" | "content">): boolean {
  if (!doc.content.trim()) return true;
  if (doc.path !== MEMORY_INDEX_PATH) return false;
  // Match the seed's complete shape, including its trailing blank line. The bot
  // may have been renamed since creation, so its current name is not a baseline.
  const heading = doc.content.split("\n")[0] ?? "";
  return heading.startsWith("# ") && doc.content === initialBotMemory(heading.slice(2));
}

export const MemoryScopeSchema = z.enum(["isolated", "shared"]);

export const MemoryDocumentSchema = z.object({
  id: Id,
  scope: MemoryScope,
  botId: Id.nullable(),
  path: z.string(),
  content: z.string(),
  revision: z.number().int(),
  updatedAt: z.string(),
});
export type MemoryDocument = z.infer<typeof MemoryDocumentSchema>;

/** Which of a bot's memory documents reach the prompt, and what did not fit. */
export const MemoryPromptDocumentUseSchema = z.object({
  scope: MemoryScope,
  path: z.string(),
  revision: z.number().int(),
  totalBytes: z.number().int().nonnegative(),
  includedBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type MemoryPromptDocumentUse = z.infer<typeof MemoryPromptDocumentUseSchema>;

export const MemoryPromptBudgetSchema = z.object({
  limitBytes: z.number().int().positive(),
  usedBytes: z.number().int().nonnegative(),
  documents: z.array(MemoryPromptDocumentUseSchema),
  omitted: z.array(MemoryPromptDocumentUseSchema),
});
export type MemoryPromptBudget = z.infer<typeof MemoryPromptBudgetSchema>;

export function omittedMemoryKilobytes(budget: MemoryPromptBudget): number {
  const bytes =
    budget.omitted.reduce((sum, entry) => sum + entry.totalBytes, 0) +
    budget.documents.reduce((sum, entry) => sum + entry.totalBytes - entry.includedBytes, 0);
  return Math.ceil(bytes / 1024);
}

/** Every bot and Space keeps its MEMORY.md index; other memory documents can be deleted. */
export const MEMORY_INDEX_PATH = "MEMORY.md";
/** Where memory entries go once their end date passes; kept out of the prompt and read via read_memory_archive. */
export const MEMORY_ARCHIVE_PATH = "ARCHIVE.md";
export function isDeletableMemoryDocument(path: string): boolean {
  return path !== MEMORY_INDEX_PATH;
}

/** The longest team learning a bot may suggest or a reviewer may approve. */
export const MEMORY_SUGGESTION_MAX_LENGTH = 1_000;

/**
 * The longest memory document a person may save by hand. Bots writing memory stay under the
 * smaller `botMemoryMaxBytes` budget; this bound only stops one save from dominating storage
 * and every later prompt that reads the document.
 */
export const MEMORY_DOCUMENT_CONTENT_MAX_LENGTH = 64_000;

/**
 * The absolute ceiling the update schema accepts at all. Documents imported or saved before
 * the normal cap existed can exceed ; a person must
 * still be able to open one and save a shorter edit, so the handler enforces the normal cap
 * only against growth (see the memory update handler).
 */
export const MEMORY_DOCUMENT_SAVE_CEILING = 1_000_000;

/** Know-how a private bot suggested from one member's chat, waiting for review. */
const MemorySuggestionSchema = z.object({
  id: Id,
  botId: Id,
  content: z.string(),
  /** The actor's own suggestion, which they see until it is reviewed. */
  mine: z.boolean(),
  createdAt: z.string(),
});
export type MemorySuggestion = z.infer<typeof MemorySuggestionSchema>;

export const MemorySuggestionListSchema = z.object({
  /** The bot's creator or a Space owner, who approve or reject what it suggests. */
  canReview: z.boolean(),
  suggestions: z.array(MemorySuggestionSchema),
});
export type MemorySuggestionList = z.infer<typeof MemorySuggestionListSchema>;

export const ReviewMemorySuggestionInput = z.object({
  suggestionId: Id,
  decision: z.enum(["approve", "reject"]),
  /** The reviewer's edit, approved in place of what the bot wrote. */
  content: z.string().trim().min(1).max(MEMORY_SUGGESTION_MAX_LENGTH).optional(),
});
