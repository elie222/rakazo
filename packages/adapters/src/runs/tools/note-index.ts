import { createHash } from "node:crypto";
import {
  deadlineSignal,
  mapConcurrent,
  redactSecrets,
  resolveActionApprovalDetail,
  unescapePromptData,
} from "@rakazo/core";
import { looksLikeCredential } from "@rakazo/core/credentials";
import { getLogger } from "@rakazo/logging";
import { withoutStamp } from "../../memory/memory-expiry.js";
import type { RunContext } from "../assembly/run-context.js";

// Keep derived copies out of ordinary provider recall, even after the feature is disabled.
function noteIndex(ctx: RunContext) {
  const provider = ctx.memory?.semantic;
  if (
    !provider?.indexNotes ||
    ctx.privateMemberUserId ||
    !ctx.memory.native ||
    !ctx.memory.scope ||
    ctx.tools.disabled.has("save_memory") ||
    !ctx.tools.offered.some((tool) => tool.name === "save_memory")
  )
    return;
  const botId =
    "notes-" +
    createHash("sha256")
      .update(JSON.stringify([ctx.context.spaceId, ctx.bot.id]))
      .digest("hex");
  return {
    provider,
    botId,
    context: { ...ctx.context, signal: deadlineSignal(8000, ctx.context.signal) },
  };
}

export async function indexSavedNotes(
  ctx: RunContext,
  before: string,
  after: string,
  operations: readonly { action: string; content?: string | null; until?: string | null }[],
) {
  const index = noteIndex(ctx);
  if (!index) return;
  const added = new Set(after.split("\n"));
  for (const line of before.split("\n")) added.delete(line);
  const notes = new Set<string>();
  for (const op of operations) {
    if (op.action === "remove" || op.until || !op.content) continue;
    const line = unescapePromptData(op.content).trim();
    if (!added.has(line)) continue;
    const content = withoutStamp(line);
    if (content && !looksLikeCredential(content) && redactSecrets(content, ctx.secrets) === content)
      notes.add(content);
  }
  if (!notes.size) return;
  // Approval for remember covers the local edit only. An automatic copy cannot ask.
  try {
    const rules = await ctx.trust.loadApprovalRules();
    if (resolveActionApprovalDetail({ toolName: "save_memory", rules }).decision !== "allow")
      return;
  } catch {
    getLogger().warn("Could not check permission to index saved memory notes");
    return;
  }
  await mapConcurrent([...notes], 3, async (content) => {
    try {
      const saved = await index.provider.save(
        { content, botId: index.botId, scope: "isolated", source: { kind: "durable" } },
        index.context,
      );
      if (saved.ok) return;
    } catch {
      /* The native transaction already succeeded. */
    }
    getLogger().warn("Could not index saved memory note");
  });
}

export async function noteMatches(ctx: RunContext, query: string) {
  const index = noteIndex(ctx);
  if (!index) return [];
  try {
    const result = await index.provider.recall(
      { query, botId: index.botId, scope: "isolated", limit: 10 },
      index.context,
    );
    if (result.ok) return result.value.map((hit) => hit.memory);
  } catch {
    /* Fall back to native search. */
  }
  getLogger().warn("Could not search indexed memory notes");
  return [];
}
