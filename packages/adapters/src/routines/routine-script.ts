import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { containsSecret } from "@rakazo/core";
import { z } from "zod";
import { operatorInstructionsText } from "../runs/assembly/operator-instructions.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { codeModeRuntime } from "../runtime/pi/tools/code-mode/code-mode.js";
import { routineTimerNonce, routineTimerScheduledFor } from "./routine-coalescing.js";

const savedScript = z.strictObject({
  key: z.string(),
  code: z.string().min(1).max(16000),
});

export async function prepareRoutineScript(
  ctx: RunContext,
  request: AgentRunRequest,
  basePrompt: string,
): Promise<AgentRunRequest["routineScript"]> {
  const { run, fence } = ctx;
  const { routineId, userId, spaceId, threadId, botId } = run;
  if (
    run.trigger !== "routine" ||
    !routineId ||
    !routineTimerScheduledFor(routineId, run.clientNonce) ||
    fence !== 1 ||
    request.turnCheckpoint ||
    request.resumeFromCheckpoint ||
    ctx.source.messagingChannelRun ||
    !codeModeRuntime(botId)
  )
    return;

  const scope = { routineId, userId, spaceId, threadId, botId };
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        1,
        scope,
        // Clearing history keeps the thread ID but retires scripts from that conversation.
        ctx.thread.historyCompactionGeneration,
        basePrompt,
        ctx.bot.instructions,
        // A saved script runs before the model reads operator rules, so a changed policy must miss.
        operatorInstructionsText() ?? "",
        request.model.provider,
        request.model.id,
        request.model.connectionId,
        request.tools,
      ]),
    )
    .digest("hex");
  // Never reach past a failed tick or one that stopped producing a reusable script.
  const previous = await ctx.deps.prisma.run.findFirst({
    where: {
      ...scope,
      trigger: "routine",
      clientNonce: { startsWith: routineTimerNonce(routineId, "") },
      createdAt: { lt: run.createdAt },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { status: true, task: { select: { routineScript: true } } },
  });
  const raw = previous?.status === "completed" && previous.task.routineScript;
  let code: string | undefined;
  if (raw) {
    try {
      const saved = savedScript.safeParse(JSON.parse(raw)).data;
      if (saved?.key === key && !containsSecret(saved.code, ctx.secrets)) code = saved.code;
    } catch {
      // An unreadable entry is a cache miss.
    }
  }
  return {
    code,
    save(source) {
      if (!containsSecret(source, ctx.secrets))
        ctx.state.routineScript = JSON.stringify({ key, code: source });
    },
  };
}
