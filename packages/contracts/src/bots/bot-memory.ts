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
/** Shared MEMORY.md holds the rules every bot follows, so it gets more room than a bot's own. */
const SHARED_MEMORY_INDEX_MAX_BYTES = 8 * 1024;
/** How many shared documents there may be before bots can no longer start a project page. */
export const SHARED_MEMORY_MAX_DOCUMENTS = 16;
/** Maximum length for a bot-started shared project path, well below Postgres index limits. */
export const SHARED_PROJECT_PAGE_MAX_PATH_LENGTH = 80;
const SHARED_PROJECT_PAGE_RE = /^projects\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
/** A bot may start a shared page for one project, such as projects/website-redesign.md. */
export function isSharedProjectPagePath(path: string): boolean {
  return path.length <= SHARED_PROJECT_PAGE_MAX_PATH_LENGTH && SHARED_PROJECT_PAGE_RE.test(path);
}
/** True when a path matches the project-page pattern but exceeds the max length. */
export function isOverlongSharedProjectPagePath(path: string): boolean {
  return path.length > SHARED_PROJECT_PAGE_MAX_PATH_LENGTH && SHARED_PROJECT_PAGE_RE.test(path);
}
/** What a bot may write to one memory document, given the configured limit for a bot's own. */
export function memoryMaxBytes(scope: MemoryScope, path: string, botMaxBytes: number): number {
  return scope === "user" && path === MEMORY_INDEX_PATH
    ? Math.max(SHARED_MEMORY_INDEX_MAX_BYTES, botMaxBytes)
    : botMaxBytes;
}
export function isDeletableMemoryDocument(path: string): boolean {
  return path !== MEMORY_INDEX_PATH;
}

/** The longest team learning a bot may suggest or a reviewer may approve. */
export const MEMORY_SUGGESTION_MAX_LENGTH = 1_000;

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
