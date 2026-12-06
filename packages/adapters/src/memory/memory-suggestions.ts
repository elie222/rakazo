import type { MemoryStore } from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { MEMORY_INDEX_PATH } from "@rakazo/contracts";
import { ClientError, retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { reviewableMemorySuggestion, settleMemorySuggestion } from "@rakazo/db";
import { stampMemoryEntry, userMemoryDate } from "./memory-expiry.js";
import { editMemory } from "./memory-tools.js";

export class MemorySuggestionReviewedError extends ClientError {
  constructor() {
    super("CONFLICT", "This suggestion was already reviewed.");
  }
}

/**
 * Settles a suggestion its reviewer approved or rejected. Approval first writes the learning, or
 * the reviewer's edit of it, into the bot's memory through the memory store, so a suggestion is
 * never marked approved without reaching it.
 */
export async function reviewMemorySuggestion(
  deps: { prisma: PrismaClient; memory: MemoryStore; now?: () => Date },
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { suggestionId: string; decision: "approve" | "reject"; content?: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  const suggestion = await reviewableMemorySuggestion(deps.prisma, actor, input.suggestionId);
  if (input.decision === "reject") {
    if (
      !(await settleMemorySuggestion(deps.prisma, actor, { id: suggestion.id, status: "rejected" }))
    )
      throw new MemorySuggestionReviewedError();
    return;
  }
  const content = (input.content ?? suggestion.content).trim();
  const today = await userMemoryDate(deps.prisma, actor.userId, deps.now?.() ?? new Date());
  const owner = { scope: "bot" as const, botId: suggestion.botId };
  const context = {
    operationId: "memory-suggestion",
    traceId: suggestion.id,
    spaceId: actor.spaceId,
    userId: actor.userId,
    botId: suggestion.botId,
    signal,
    manualEdit: true,
  };
  // A concurrent save changes the revision, so re-read and add the entry again.
  await retry(
    async () => {
      const existing = (await deps.memory.read({ ...owner, path: MEMORY_INDEX_PATH }, context))
        .documents[0];
      const edit = editMemory(existing?.content ?? "", [
        { action: "add", content: stampMemoryEntry(content, today) },
      ]);
      if ("error" in edit)
        throw new ClientError("CONFLICT", "This bot's memory is full. Make room, then approve.");
      if (edit.content === (existing?.content ?? "")) return;
      await deps.memory.commit(
        {
          ...owner,
          path: MEMORY_INDEX_PATH,
          content: edit.content,
          expectedRevision: existing?.revision ?? 0,
        },
        context,
      );
    },
    {
      attempts: 3,
      delayMs: 0,
      retryable: (error) => error instanceof MemoryRevisionConflictError,
      signal,
    },
  );
  // A second reviewer approving the same learning adds nothing new: memory skips repeats.
  if (
    !(await settleMemorySuggestion(deps.prisma, actor, {
      id: suggestion.id,
      status: "approved",
      ...(content === suggestion.content ? {} : { content }),
    }))
  )
    throw new MemorySuggestionReviewedError();
}
