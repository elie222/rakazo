import * as z from "zod";

/** Postgres stores no NUL byte in text, so identifiers and exact lookup filters never contain one. */
export const NO_NUL_MESSAGE = "Must not contain a NUL byte";
export const hasNoNulByte = (value: string) => !value.includes("\u0000");

export const Id = z.string().min(1).refine(hasNoNulByte, NO_NUL_MESSAGE);
export const IsoDate = z.string().datetime({ offset: true });

export const ActorSchema = z.object({
  userId: Id,
  spaceId: Id,
  email: z.string().email(),
  /** Deprecated wire field. App accounts have no deployment role; always false. */
  isDeploymentOwner: z.boolean(),
});
export type Actor = z.infer<typeof ActorSchema>;

export const RunStatus = z.enum([
  "queued",
  "leased",
  "running",
  "waiting_input",
  "waiting_takeover",
  "completed",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const ThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

/** The effort a thinking model runs at when nothing chose one. */
export const DEFAULT_THINKING_LEVEL = "medium" satisfies ThinkingLevel;

const ModelProviderIdSchema = z.string().trim().min(1).max(80);
const ModelIdSchema = z.string().trim().min(1).max(200);

/** Nullable model override fields accepted by bot and routine update inputs. */
export const OptionalModelChoiceFields = {
  modelProvider: ModelProviderIdSchema.nullable().optional(),
  modelId: ModelIdSchema.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
};

/** Filters raw values (from an ACP CLI or stored secret) to unique, valid thinking levels. */
export function parseThinkingLevels(values: readonly unknown[]): ThinkingLevel[] {
  const levels: ThinkingLevel[] = [];
  const seen = new Set<ThinkingLevel>();
  for (const raw of values) {
    const normalized = typeof raw === "string" ? raw.trim() : raw;
    const parsed = ThinkingLevelSchema.safeParse(normalized);
    if (!parsed.success || seen.has(parsed.data)) continue;
    seen.add(parsed.data);
    levels.push(parsed.data);
  }
  return levels;
}

/** How a bot talks to people while it works: its written text, or only the messages it sends. */
export const ReplyModeSchema = z.enum(["chat", "messages"]);
export type ReplyMode = z.infer<typeof ReplyModeSchema>;

/** One chat every member shares, or a private chat and memory for each member. */
export const ConversationModeSchema = z.enum(["shared", "private"]);
export type ConversationMode = z.infer<typeof ConversationModeSchema>;

/** "member" is one member's private memory with a bot whose chats are private. */
export const MemoryScope = z.enum(["bot", "user", "member"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

/**
 * A computer provider's id. Opaque here: the adapters own the list of providers and check an id
 * against it, so a stored kind this build no longer has still reads.
 */
export const SandboxKind = z.string().min(1);
export type SandboxKind = z.infer<typeof SandboxKind>;
