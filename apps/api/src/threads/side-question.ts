import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import type { Actor, SideChatTurn, ThreadMessage } from "@rakazo/contracts";
import { SIDE_ANSWER_MAX_LENGTH } from "@rakazo/contracts";
import { anySignal, ClientError, deadlineSignal, sliceWellFormed } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { historyMessageText, memberHasModelAccess, recordUsage } from "@rakazo/db";
import { resolveAnswerModel } from "../meetings/meeting-answers.js";
import { SIDE_QUESTION_INSTRUCTIONS } from "./side-question.prompt.js";
import { loadMessagePage } from "./thread-message-pages.js";

/** How far back the side chat reads the main chat. */
const CONTEXT_MESSAGES = 40;
const CONTEXT_MAX_CHARS = 24_000;
const MESSAGE_MAX_CHARS = 4_000;
const MAX_REPLY_TOKENS = 1_024;
const ANSWER_TIMEOUT_MS = 45_000;

type History = AgentRunRequest["history"];

/**
 * The chat's latest text as the bot's history, newest kept first when the budget runs out.
 * Only the bot's own replies count as its turns; everything else is the person's side.
 */
export function sideChatHistory(messages: readonly ThreadMessage[], botId: string): History {
  const history: History = [];
  let budget = CONTEXT_MAX_CHARS;
  for (const message of [...messages].reverse()) {
    if (message.role === "system") continue;
    const text = historyMessageText(message.blocks).trim();
    if (!text) continue;
    const content = sliceWellFormed(text, Math.min(MESSAGE_MAX_CHARS, budget));
    budget -= content.length;
    history.push({
      role: message.role === "bot" && message.botId === botId ? "assistant" : "user",
      content,
    });
    if (budget <= 0) break;
  }
  return history.reverse();
}

export function createSideQuestions(deps: {
  prisma: PrismaClient;
  runtime: AgentRuntime;
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId: string;
  }) => Promise<AgentRunRequest["model"]>;
  billingEnabled?: boolean;
}) {
  return async (
    actor: Actor,
    target: { botId: string; threadId: string },
    input: { question: string; turns: SideChatTurn[] },
    signal?: AbortSignal,
  ): Promise<string> => {
    const scope = { userId: actor.userId, spaceId: actor.spaceId, botId: target.botId };
    if (deps.billingEnabled && !(await memberHasModelAccess(deps.prisma, scope))) {
      throw new ClientError("FORBIDDEN", "An active plan is required to use this bot’s model.");
    }
    const model = await resolveAnswerModel(deps, scope);
    const page = await loadMessagePage(deps.prisma, target.threadId, undefined, CONTEXT_MESSAGES);
    const history: History = [
      ...sideChatHistory(page.messages, target.botId),
      ...input.turns.flatMap((turn) => [
        { role: "user" as const, content: turn.question },
        { role: "assistant" as const, content: turn.answer },
      ]),
    ];
    const id = `side-question:${randomUUID()}`;
    const onUsage: NonNullable<AgentRunRequest["onUsage"]> = async (event) => {
      await recordUsage(deps.prisma, event, { ...scope, operationId: id, operationKind: "answer" });
    };
    const stop = new AbortController();
    const budget = deadlineSignal(
      ANSWER_TIMEOUT_MS,
      signal ? anySignal([stop.signal, signal]) : stop.signal,
    );
    try {
      for await (const event of deps.runtime.run(
        {
          botId: target.botId,
          runId: id,
          threadId: id,
          model: {
            ...model,
            maxTokens: Math.min(model.maxTokens ?? MAX_REPLY_TOKENS, MAX_REPLY_TOKENS),
          },
          prompt: input.question,
          instructions: SIDE_QUESTION_INSTRUCTIONS,
          history,
          tools: [],
          usageOperationKind: "answer",
          onUsage,
        },
        { ...scope, operationId: id, traceId: id, signal: budget },
      )) {
        if (event.type === "usage" && !event.accounted) await onUsage(event);
        if (event.type === "done") {
          budget.throwIfAborted();
          const answer = event.text?.trim();
          if (answer) return sliceWellFormed(answer, SIDE_ANSWER_MAX_LENGTH);
          break;
        }
      }
    } finally {
      stop.abort();
    }
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      "The bot couldn’t answer this question. Try again.",
    );
  };
}
