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
import { canDisableModelRetries, listPiCatalog } from "../runtime/pi/models/pi-models.js";
import { reviewInstructions } from "./review.prompt.js";
import type { Owner, Pending } from "./state.js";
import { fingerprint, SourceUnavailable } from "./state.js";

type Scope = Owner & { botId: string };
const answer = z.strictObject({
  index: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(200),
  quote: z.string().trim().min(8).max(320),
  draft: z.string().trim().max(800).nullish(),
  deadline: z.iso.datetime({ offset: true }).or(z.literal("")).nullish(),
});
export function excerpt(text: string) {
  const first = text.slice(0, 4000).split(/(?:^|\n)\s*(?:>|-{3,}|_{3,})/u, 1)[0] ?? "";
  // Keep likely years and round quantities in prose. Mask ambiguous numbers in any language.
  return redactKeptToolText(first, [])
    .replace(/(?:https?:\/\/|www\.)\S+|<[^>]*>|[\w-]{25,}/giu, " ")
    .replace(/\b\d{4,8}\b/gu, (digits, offset: number, line: string) => {
      if (!/^(?:(?:19|20)\d\d|\d{2,3}00)$/u.test(digits)) return " ";
      const before = line.slice(0, offset).replace(/ +$/u, "");
      const after = line.slice(offset + digits.length);
      if (
        /[=:]$/u.test(before) ||
        /\b(?:otp|pin|2fa|code|passcode|token|password|c[oó]digo)\b/iu.test(before.slice(-50))
      )
        return " ";
      return /\p{L}$/u.test(before) || /^ +\p{L}/u.test(after) ? digits : " ";
    })
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 850);
}
export function suggestions(raw: string, batch: InboxRequest[], sourceId: string, now: number) {
  const result: Pending[] = [];
  if (raw.length > 10000) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > 8) return [];
    const used = new Set<number>();
    for (const entry of parsed) {
      const decision = answer.safeParse(entry);
      if (!decision.success) continue;
      const item = decision.data;
      const msg = batch[item.index];
      if (!msg || used.has(item.index) || !msg.text.includes(item.quote)) continue;
      if (
        [item.reason, item.draft ?? ""].some(
          (s) => /https?:\/\/|www\.|<[^>]*>/iu.test(s) || redactKeptToolText(s, []) !== s,
        )
      )
        continue;
      used.add(item.index);
      const expiresAt = Math.min(
        msg.received + 48 * 3600000,
        item.deadline ? Date.parse(item.deadline) : Infinity,
      );
      if (expiresAt <= now) continue;
      result.push({
        id: randomUUID(),
        sourceId,
        key: fingerprint(msg.id),
        thread: msg.thread,
        version: fingerprint(msg.text),
        sender: msg.sender,
        subject: msg.subject,
        expiresAt,
        title: item.reason,
        details: item.quote,
        draft: item.draft || undefined,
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
    if (agentCli(model.provider) || !canDisableModelRetries(model.provider))
      throw new SourceUnavailable();
    assertModelProviderAllowed(model.provider);
    const recipient = aiRecipient({
      provider: model.provider,
      baseUrl: model.baseUrl,
      use: "model",
    });
    if (!recipient || (await declinedAiRecipientKeys(this.db, scope)).has(recipient.key))
      throw new SourceUnavailable();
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
    reserve: () => Promise<boolean>,
  ) {
    const { model, consent } = await this.recipient(scope);
    if (approved !== consent.key) throw new SourceUnavailable();
    const { botId, spaceId, userId } = scope;
    const owner = await this.db.user.findUnique({
      where: { id: userId },
      select: { timezone: true },
    });
    const operationId = randomUUID();
    const usage = { spaceId, botId, userId, operationId, operationKind: "setup" as const };
    let raw = "";
    let interactive = false;
    signal.throwIfAborted();
    if (!(await reserve())) return [];
    signal.throwIfAborted();
    for await (const event of this.runtime.run(
      {
        botId,
        threadId: operationId,
        runId: operationId,
        usageOperationKind: "setup",
        privateContent: true,
        singleAttempt: true,
        onUsage: async (event) => {
          await recordUsage(this.db, event, usage);
        },
        prompt: JSON.stringify({
          now: new Date().toISOString(),
          timeZone: owner?.timezone ?? "UTC",
          messages: batch.map(({ text, received }, index) => ({
            index,
            text,
            received: new Date(received).toISOString(),
          })),
        }),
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
