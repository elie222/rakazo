import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";

const RESPONSE_BLOCK_KINDS = new Set<string>([
  "card",
  "chart",
  "products",
  "money",
  "app",
  "ask",
  "choice",
  "app_connect",
  "feedback_receipt",
  "tool_question",
  "connect",
  "computer",
  "voice_call",
  "call_request",
  "phone_call",
  "image",
  "file",
  "page",
  "handoff",
  "skill_draft",
  "mcp_approval",
  "child_bot",
  "cloud_agent",
] satisfies MessageBlock["kind"][]);

/** Only actual reply output counts; working/activity placeholders do not. */
export function isRunResponse(type: string, payload: Record<string, unknown>): boolean {
  if (type === "thread.progress") {
    return (
      payload.streaming === true &&
      payload.activity !== true &&
      [payload.text, payload.delta].some(
        (value) => typeof value === "string" && value.trim().length > 0,
      )
    );
  }
  if (type !== "thread.message.created" || payload.role !== "bot" || !Array.isArray(payload.blocks))
    return false;
  return payload.blocks.some((block: unknown) => {
    if (!block || typeof block !== "object" || !("kind" in block)) return false;
    if (block.kind === "text")
      return "text" in block && typeof block.text === "string" && block.text.trim().length > 0;
    return typeof block.kind === "string" && RESPONSE_BLOCK_KINDS.has(block.kind);
  });
}

export const runTimingSelect = {
  trigger: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  firstResponseAt: true,
  sourceMessage: { select: { createdAt: true } },
} as const;

export function runTimingFields(run: {
  trigger: string;
  createdAt: Date;
  startedAt: Date | null;
  firstResponseAt: Date | null;
  completedAt: Date | null;
  sourceMessage: { createdAt: Date } | null;
}): Record<string, string | number> {
  const origin = run.sourceMessage?.createdAt ?? run.createdAt;
  // A non-streaming reply can be written after the run is marked complete in the same transaction.
  const endAt =
    run.completedAt && run.firstResponseAt && run.firstResponseAt > run.completedAt
      ? run.firstResponseAt
      : run.completedAt;
  const elapsed = (end: Date, start: Date) => Math.max(0, end.getTime() - start.getTime());
  return {
    "run.trigger": run.trigger,
    "run.pre_run_wait_ms": elapsed(run.createdAt, origin),
    ...(run.startedAt ? { "run.queue_wait_ms": elapsed(run.startedAt, run.createdAt) } : {}),
    ...(run.firstResponseAt
      ? { "run.first_response_ms": elapsed(run.firstResponseAt, origin) }
      : {}),
    ...(endAt
      ? {
          "run.total_ms": elapsed(endAt, origin),
          ...(run.startedAt ? { "run.execution_wall_ms": elapsed(endAt, run.startedAt) } : {}),
        }
      : {}),
  };
}

/** Observability failures must never fail a committed user operation. */
export async function readRunTimingFields(prisma: PrismaClient, runId: string) {
  try {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: runTimingSelect,
    });
    return run ? runTimingFields(run) : {};
  } catch {
    return {};
  }
}
