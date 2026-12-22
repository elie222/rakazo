import type { AgentRunRequest, AgentToolCompletion } from "@rakazo/adapter-kit";
import type { ToolStepCall } from "@rakazo/contracts";
import { storedImageMimeType } from "@rakazo/contracts";
import { isRecord, redactSecrets } from "@rakazo/core";
import { isForeignKeyViolation } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { redactToolArgsForReview } from "../../approvals/auto-review.js";
import { redactKeptToolText, sanitizeConnectorError } from "../../integrations/connector-safety.js";
import { PICTURE_READING_TOOLS } from "../../media/tool-result-image.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import { expireToolResultNotice } from "../../runtime/context/tool-result-recovery.prompt.js";
import { READ_TOOL_RESULT } from "../../runtime/context/tool-result-recovery.tool-definition.js";
import {
  mapTurnTranscript,
  turnTranscriptResults,
} from "../../runtime/pi/pi-runtime-transcript.js";
import { storeStepScreenshot } from "../../storage/thread-artifacts.js";
import type { ReplyState, RunContext } from "../assembly/run-context.js";
import { SECRET_TOOL, toolCompletionOutcome } from "./tool-completion-audit.js";

/**
 * The most of one call's result, or of any one text in its arguments, kept for later turns. The
 * bound is applied once, when the reply is saved, so the replay of a reply never changes.
 */
export const TOOL_CALL_TEXT_MAX_CHARS = 1_000;
/**
 * The most of all results one reply keeps. The newest results are often the ones that decided the
 * answer, so once a reply's results reach it, the oldest are left out first.
 */
export const TOOL_REPLY_RESULTS_MAX_CHARS = 8_000;
/** Lists and nesting in arguments are kept generously; only pathological shapes are bounded. */
const ARGUMENT_ITEMS_MAX = 100;
const ARGUMENT_DEPTH_MAX = 8;

/** Stands in for an image a call returned; replay says what the bot wrote after seeing it. */
export const IMAGE_NOT_KEPT = "[image not kept]";
/** Stands in for an older result left out to keep the reply's newer ones. */
export const RESULT_NOT_KEPT = "[result not kept]";

const notKept = (chars: number) => `\n… [${chars} characters not kept] …\n`;

/** The largest a saved result gets: its kept text and the note of what was left out. */
export const TOOL_CALL_SAVED_TEXT_MAX_CHARS =
  TOOL_CALL_TEXT_MAX_CHARS + notKept(Number.MAX_SAFE_INTEGER).length;

/**
 * Keep the start and end with a note about what was left out. The redaction margin catches
 * secrets at the edges of the kept parts.
 */
export function bounded(text: string, max: number, secrets: string[] = []): string {
  const clean = (part: string) => redactKeptToolText(part, secrets);
  if (text.length <= max) return clean(text);
  const margin = 200;
  const headLength = Math.floor(max * 0.7);
  const tailLength = max - headLength;
  const head = clean(text.slice(0, headLength + margin)).slice(0, headLength);
  const tail = clean(text.slice(-(tailLength + margin))).slice(-tailLength);
  return `${head}${notKept(text.length - max)}${tail}`;
}

function keptArgument(value: unknown, depth: number, secrets: string[]): unknown {
  if (typeof value === "string") return bounded(value, TOOL_CALL_TEXT_MAX_CHARS, secrets);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= ARGUMENT_DEPTH_MAX) return "[nested too deep to keep]";
  if (Array.isArray(value))
    return value.slice(0, ARGUMENT_ITEMS_MAX).map((item) => keptArgument(item, depth + 1, secrets));
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, ARGUMENT_ITEMS_MAX)
        .map(([key, item]) => [key, keptArgument(item, depth + 1, secrets)]),
    );
  return undefined;
}

/**
 * A call's arguments as the model sent them, for later turns to replay: the run's secrets and
 * credential-like keys redacted as for an approval review, and only very long texts bounded.
 */
export function keptToolArguments(args: unknown, secrets: string[]): ToolStepCall["arguments"] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "{}";
  return JSON.stringify(
    keptArgument(redactToolArgsForReview(args as Record<string, unknown>, secrets), 0, secrets),
  );
}

// Re-read meeting transcripts through their access policy, including after deletion.
const resultNeverKept = (completion: AgentToolCompletion) =>
  Boolean(completion.paused) ||
  SECRET_TOOL.test(completion.name) ||
  completion.name === READ_MEETING_TRANSCRIPT ||
  completion.name === READ_TOOL_RESULT;

/** What the model read back from a call (or its error), redacted and bounded to `max`. */
export function keptToolResult(
  completion: AgentToolCompletion,
  secrets: string[],
  max = TOOL_CALL_TEXT_MAX_CHARS,
): string | undefined {
  if (resultNeverKept(completion)) return undefined;
  if (
    completion.name === "read_history" &&
    isRecord(completion.result) &&
    isRecord(completion.result.details) &&
    completion.result.details.codeModeInspection === true
  )
    return undefined;
  let text: string;
  if (completion.error !== undefined) text = sanitizeConnectorError(completion.error, secrets);
  else {
    const content = (completion.result as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return undefined;
    text = content
      .map((part: { type?: unknown; text?: unknown }) =>
        part?.type === "text" && typeof part.text === "string"
          ? part.text
          : part?.type === "image"
            ? IMAGE_NOT_KEPT
            : "",
      )
      .filter(Boolean)
      .join("\n");
  }
  const whole = expireToolResultNotice(text.trim());
  return whole ? bounded(whole, max, secrets) : undefined;
}

/**
 * Whether a run may replay what this bot's earlier replies' tools were sent and returned. Only a
 * run the owner started themselves, directly in their own chat or with their own team-chat
 * message, gets them, and so does an inbound event (a webhook, email, GitHub or chat-app event)
 * for the owner's own routine. Every other run (other bots, connected agents, channels,
 * schedules, other members, guests, and any trigger added later) sees those replies as everyone
 * did, so tool output never reaches someone it wasn't for.
 */
export function runReplaysToolHistory(
  trigger: string,
  source: { fromUser: boolean; nonOwnerChat: boolean },
): boolean {
  if (source.nonOwnerChat) return false;
  switch (trigger) {
    case "user":
    // compat-shim(after v0.40.0): "call_end".
    case "call_end":
      return true;
    case "follow_up":
      return source.fromUser;
    case "messaging":
      // Only the owner's own message: a channel or another person is nonOwnerChat above.
      return true;
    // Its reply stays in the owner's chat, read by those who could already ask there, and the
    // event already counts as outside content, so replay adds no reader and lifts no guard.
    // Without its real calls, a model answering many events copies their text summary instead.
    case "webhook":
      return true;
    // A run resumed after its question or a takeover is the same run, keeping its own trigger and
    // source, so it inherits the original's answer here. A run recorded as "resume" names no
    // original run to trace, so it is refused with every other trigger.
    default:
      return false;
  }
}

/**
 * The runtime's record of a turn as the reply keeps it: tool arguments and results cleaned as
 * kept calls are, the run's secrets redacted everywhere, and none for a turn that used a tool
 * whose results are never kept.
 */
export function keptTurnTranscript(transcript: string, secrets: string[]): string | undefined {
  return mapTurnTranscript(
    transcript,
    (text, kind) =>
      kind === "arguments" || kind === "result"
        ? redactKeptToolText(text, secrets)
        : redactSecrets(text, secrets),
    (name) => {
      if (!SECRET_TOOL.test(name)) return true;
      getLogger().info("model.turn_transcript_skipped", { reason: "restricted-tool" });
      return false;
    },
    (args) => redactToolArgsForReview(args, secrets),
  );
}

/** Adds a finished call's result to the call its step keeps, within the reply's result budget. */
export function keepToolStepResult(
  reply: Pick<
    ReplyState,
    "toolStepCalls" | "keptResultChars" | "latestScreenshot" | "earlyCompletions"
  >,
  completion: AgentToolCompletion,
  secrets: string[],
): void {
  const call = reply.toolStepCalls.get(completion.executionId);
  if (call?.viaCodeMode) return;
  if (!call) {
    // A fast call can finish before its own call event is handled; that handler keeps it then.
    reply.earlyCompletions ??= new Map();
    reply.earlyCompletions.set(completion.executionId, completion);
    return;
  }
  // An error, an error result or a non-zero exit, as the step's outcome counts it.
  const failed = toolCompletionOutcome(completion) === "failed" ? ({ failed: true } as const) : {};
  const result = keptToolResult(completion, secrets);
  const image = screenshotOf(completion);
  if (image) reply.latestScreenshot = { executionId: completion.executionId, ...image };
  reply.toolStepCalls.set(completion.executionId, {
    ...call,
    ...(result === undefined ? {} : { result }),
    ...failed,
  });
  if (result === undefined) return;
  reply.keptResultChars += result.length;
  leaveOutOldestResults(reply, completion.executionId);
}

/**
 * Leaves out the reply's oldest results, never the newest, until its results fit the budget. A
 * result that held an image still says so: without that, a later turn reads a picture the bot
 * looked at as one that never came back.
 */
function leaveOutOldestResults(
  reply: Pick<ReplyState, "toolStepCalls" | "keptResultChars">,
  newest: string,
): void {
  for (const [executionId, call] of reply.toolStepCalls) {
    if (reply.keptResultChars <= TOOL_REPLY_RESULTS_MAX_CHARS) return;
    // Calls are inserted in start order, so the latest completion can be anywhere.
    if (executionId === newest) continue;
    const kept = call.result;
    if (kept === undefined || kept === RESULT_NOT_KEPT || kept === IMAGE_NOT_KEPT) continue;
    const stand = kept.includes(IMAGE_NOT_KEPT) ? IMAGE_NOT_KEPT : RESULT_NOT_KEPT;
    reply.keptResultChars += stand.length - kept.length;
    reply.toolStepCalls.set(executionId, { ...call, result: stand });
  }
}

/**
 * Whether replayed history hands the model any kept result or screenshot. Such text could carry
 * injected instructions, even from a tool that reads the bot's own state (a saved page holds what
 * an earlier run copied in), so the run starts as one that has read outside content.
 */
export function historyReplaysOutsideContent(history: AgentRunRequest["history"]): boolean {
  return history.some(
    (entry) =>
      Boolean(turnTranscriptResults(entry.transcript)?.length) ||
      entry.segments?.some(
        (segment) =>
          "steps" in segment &&
          segment.steps.some((step) =>
            step.calls?.some(
              (call) =>
                (call.result !== undefined && call.result !== RESULT_NOT_KEPT) ||
                call.image !== undefined,
            ),
          ),
      ),
  );
}

/** The kept results replayed history hands the model, oldest first. */
export function historyToolResults(history: AgentRunRequest["history"]): unknown[] {
  return history.flatMap(
    (entry) =>
      // A stored turn replays its results whole, so those are what the model reads. One that
      // cannot be read replays from the reply's kept results.
      turnTranscriptResults(entry.transcript) ??
      (entry.segments ?? []).flatMap((segment) =>
        "steps" in segment
          ? segment.steps.flatMap((step) =>
              (step.calls ?? []).flatMap((call) =>
                call.result === undefined || call.result === RESULT_NOT_KEPT ? [] : [call.result],
              ),
            )
          : [],
      ),
  );
}

/** The image a call returned (a screenshot), when it is one this product stores. */
function screenshotOf(completion: AgentToolCompletion) {
  if (
    completion.paused ||
    completion.error !== undefined ||
    SECRET_TOOL.test(completion.name) ||
    PICTURE_READING_TOOLS.has(completion.name)
  )
    return undefined;
  const content = (completion.result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const part = content.findLast((item: { type?: unknown }) => item?.type === "image") as
    | { data?: unknown; mimeType?: unknown }
    | undefined;
  const mimeType =
    typeof part?.mimeType === "string" ? storedImageMimeType(part.mimeType) : undefined;
  if (!mimeType || typeof part?.data !== "string") return undefined;
  return { mimeType, data: new Uint8Array(Buffer.from(part.data, "base64")) };
}

/**
 * Saves the screenshot the reply's last image-returning call took, and points that call at it, so
 * a later turn replays the reply with the image as the bot saw it. Saved once, with the reply, so
 * the stored reply (and its replay) never changes afterwards. A failed save leaves the call as
 * `[image not kept]`, as before.
 */
export async function saveLatestStepScreenshot(ctx: RunContext): Promise<void> {
  const { reply } = ctx.state;
  const shot = reply.latestScreenshot;
  reply.latestScreenshot = undefined;
  const call = shot && reply.toolStepCalls.get(shot.executionId);
  if (!shot || !call || !ctx.deps.artifacts) return;
  try {
    const artifactId = await storeStepScreenshot(
      { prisma: ctx.deps.prisma, artifacts: ctx.deps.artifacts },
      {
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        botId: ctx.bot.id,
        groupId: ctx.thread.groupId ?? undefined,
        runId: ctx.runId,
        operationId: `${ctx.runId}:${shot.executionId}:screenshot`,
        image: shot,
      },
    );
    reply.toolStepCalls.set(shot.executionId, { ...call, image: { artifactId } });
  } catch (error) {
    if (isForeignKeyViolation(error)) {
      const bot = await bestEffort(
        "check the screenshot's bot after a rejected save",
        ctx.deps.prisma.bot.findUnique({
          where: { id: ctx.bot.id, spaceId: ctx.run.spaceId },
          select: { id: true },
        }),
      );
      if (bot === null) return;
    }
    getLogger().error("step screenshot save", error);
  }
}
