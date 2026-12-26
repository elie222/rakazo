import { randomUUID } from "node:crypto";
import type { AgentRunModel, AgentRuntime, InboxRequest } from "@rakazo/adapter-kit";
import { canonicalPiProviderId } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordUsage } from "@rakazo/db";
import { z } from "zod";
import { agentCli } from "../cli-models/agent-clis.js";
import { redactKeptToolText } from "../integrations/connector-safety.js";
import { aiRecipient } from "../models/ai-consent.js";
import { declinedAiRecipientKeys } from "../models/model-ai-recipient.js";
import { assertModelProviderAllowed } from "../models/model-provider-allowlist.js";
import { listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { reviewInstructions } from "./review.prompt.js";
import type { Owner, Pending } from "./state.js";
import { fingerprint } from "./state.js";

type Scope = Owner & { botId: string };
const answer = z
  .array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      reason: z.string().trim().min(1).max(200),
      quote: z.string().trim().min(8).max(320),
      draft: z.string().trim().max(800).optional(),
    }),
  )
  .max(8);
export function excerpt(text: string) {
  const first = text.slice(0, 4000).split(/(?:^|\n)\s*(?:>|-{3,}|_{3,})/u, 1)[0] ?? "";
  return redactKeptToolText(first, [])
    .replace(/(?:https?:\/\/|www\.)\S+|<[^>]*>|\b\d{4,8}\b|[\w-]{25,}/giu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 850);
}
export function suggestions(raw: string, batch: InboxRequest[], sourceId: string, now: number) {
  const result: Pending[] = [];
  if (raw.length > 10000) return result;
  try {
    const parsed = answer.parse(JSON.parse(raw));
    const used = new Set<number>();
    for (const item of parsed) {
      const msg = batch[item.index];
      if (!msg || used.has(item.index) || !msg.text.includes(item.quote)) return [];
      if (
        [item.reason, item.draft ?? ""].some((s) => excerpt(s) !== s.replace(/\s+/gu, " ").trim())
      )
        return [];
      used.add(item.index);
      const expiresAt = msg.received + 48 * 3600000;
      if (expiresAt <= now) continue;
      result.push({
        id: randomUUID(),
        sourceId,
        key: fingerprint(msg.id),
        thread: msg.thread,
        version: fingerprint(msg.text),
        expiresAt,
        title: item.reason,
        details: item.quote,
        draft: item.draft,
      });
    }
  } catch {
    return [];
  }
  return result;
}

export class InboxReview {
  constructor(
    private readonly db: PrismaClient,
    private readonly runtime: AgentRuntime,
    private readonly resolveModel: (scope: Scope) => Promise<AgentRunModel>,
  ) {}
  async recipient(scope: Scope) {
    const { spaceId, userId, botId } = scope;
    const model = await this.resolveModel({ spaceId, userId, botId });
    if (agentCli(model.provider)) throw new Error("An isolated model is required");
    assertModelProviderAllowed(model.provider);
    const recipient = aiRecipient({
      provider: model.provider,
      baseUrl: model.baseUrl,
      use: "model",
    });
    if (!recipient || (await declinedAiRecipientKeys(this.db, scope)).has(recipient.key))
      throw new Error("Model unavailable");
    const key = fingerprint([
      spaceId,
      userId,
      botId,
      model.connectionId,
      model.id,
      model.provider,
      recipient.key,
      model.accountId,
      model.projectId,
      model.gatewayId,
    ]);
    const provider = canonicalPiProviderId(model.provider);
    const entry = listPiCatalog().find(
      (item) => item.provider === provider && item.id === model.id,
    );
    return { model, consent: { model: entry?.label ?? model.id, key, recipient: recipient.name } };
  }
  async review(
    scope: Scope,
    sourceId: string,
    approved: string,
    batch: InboxRequest[],
    signal: AbortSignal,
    authorize: () => Promise<void>,
  ) {
    const { model, consent } = await this.recipient(scope);
    if (approved !== consent.key) throw new Error("Consent changed");
    const { botId, spaceId, userId } = scope;
    const operationId = randomUUID();
    const usage = { spaceId, botId, userId, operationId, operationKind: "setup" as const };
    let raw = "";
    let interactive = false;
    await authorize();
    signal.throwIfAborted();
    for await (const event of this.runtime.run(
      {
        botId,
        threadId: operationId,
        runId: operationId,
        usageOperationKind: "setup",
        privateContent: true,
        onUsage: async (event) => {
          await recordUsage(this.db, event, usage);
        },
        prompt: JSON.stringify(batch.map(({ text }, index) => ({ index, text }))),
        instructions: reviewInstructions,
        history: [],
        tools: [],
        fallbackModels: [],
        allowSilentEmpty: true,
        model: {
          ...model,
          maxTokens: Math.min(model.maxTokens ?? 1400, 1400),
          fixedPersonalConnection: true,
        },
      },
      {
        botId,
        spaceId,
        userId,
        operationId,
        traceId: operationId,
        signal: deadlineSignal(20000, signal),
      },
    )) {
      if (event.type === "usage" && !event.accounted) await recordUsage(this.db, event, usage);
      // Discard interactive turns, but drain the stream for their usage records.
      if (
        event.type === "tool" ||
        event.type === "ask" ||
        event.type === "takeover" ||
        event.type === "subagent"
      )
        interactive = true;
      if (event.type === "done" && event.text) raw = event.text;
    }
    return interactive ? [] : suggestions(raw, batch, sourceId, Date.now());
  }
}
