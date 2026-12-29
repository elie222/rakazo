import { createHash } from "node:crypto";
import type { ToolCallStreak } from "@rakazo/core";
import { trackToolCallStreak } from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { TOOL_LOOP_WINDOW_WARNING } from "./tool-loop.prompt.js";
import { toolResultError } from "./tool-result-error.js";

const LOOP_GUARD_STOP_PREFIX = "I got stuck calling ";
const LOOP_GUARD_STOP_COUNT_PATTERN =
  " with (?:(?:nearly )?the same input|the same result|too many actions|repeating calls) ";
const LOOP_GUARD_STOP_SUFFIX =
  " times in a row without making progress, so I stopped early. Try rephrasing this, or ask me to try a different approach.";
const LOOP_GUARD_STOP_PATTERN = new RegExp(
  `^${LOOP_GUARD_STOP_PREFIX}.+${LOOP_GUARD_STOP_COUNT_PATTERN}\\d+${LOOP_GUARD_STOP_SUFFIX.replaceAll(".", "\\.")}$`,
);

/**
 * Which run stopped the loop and the count its stop message gives: one call repeated exactly,
 * calls that differ only by digits, or one tool whose answer stayed the same whatever its input.
 */
export function loopGuardStop(streak: LoopGuardStreak): {
  kind: "identical" | "similar" | "same_result";
  count: number;
} {
  const shapeCount = streak.shapeCount ?? 0;
  const failed = (streak.failures ?? 0) >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS - 1;
  if (!failed && shapeCount < MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS)
    return { kind: "same_result", count: streak.sameResultCount ?? 0 };
  // Short of the similar limit, only a repeated failure stops a run, and that is an identical one.
  return streak.count >= MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS ||
    shapeCount < MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS
    ? { kind: "identical", count: streak.count }
    : { kind: "similar", count: toolCallStreakLength(streak) };
}

const LOOP_GUARD_STOP_REPEATS = {
  identical: "the same input",
  similar: "nearly the same input",
  same_result: "the same result",
};

export function loopGuardStopText(toolName: string, streak: LoopGuardStreak): string {
  const { kind, count } = loopGuardStop(streak);
  return `${LOOP_GUARD_STOP_PREFIX}${toolName} with ${LOOP_GUARD_STOP_REPEATS[kind]} ${count}${LOOP_GUARD_STOP_SUFFIX}`;
}

export function overLimitStopText(toolName: string, count: number): string {
  return `${LOOP_GUARD_STOP_PREFIX}${toolName} with too many actions ${count}${LOOP_GUARD_STOP_SUFFIX}`;
}

export function crossToolLoopStopText(toolName: string, count: number): string {
  return `${LOOP_GUARD_STOP_PREFIX}${toolName} with repeating calls ${count}${LOOP_GUARD_STOP_SUFFIX}`;
}

export function isLoopGuardStopText(text: string): boolean {
  return LOOP_GUARD_STOP_PATTERN.test(text);
}

// Same tool, same arguments, failing this many times in a row means the agent is stuck.
const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 6;
// Arguments that differ only by digits in their text (`echo noop-1`, `echo noop-2`) can be a real
// sequence such as reading a file in chunks or paging through a site, so they get more room. So
// does an identical call that keeps succeeding with the same answer: it may be waiting on a page,
// and one tool that keeps getting the same answer whatever its input.
const MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS = 25;
const FAILED_RESULT = "failed:";

// A batch over the action limit is refused unrun. Sending another one is a loop the model rarely
// leaves on its own, so it is told on the repeat and the run ends on this one.
export const MAX_CONSECUTIVE_OVER_LIMIT_ACTION_CALLS = 4;
/** The most actions one `computer_act` or `browser_act` call may carry. */
export const MAX_ACTIONS_PER_CALL = 24;

/** A double click expands to two computer actions; every other action stays as one. */
export function computerActionCount(action: unknown): number {
  if (!action || typeof action !== "object") return 1;
  const { kind, double } = action as { kind?: unknown; double?: unknown };
  return kind === "click" && double === true ? 2 : 1;
}

/** Counts consecutive over-limit `computer_act`/`browser_act` batches; other calls leave it alone. */
export function advanceOverLimitActionCalls(count: number, name: string, args: unknown): number {
  if (name !== "computer_act" && name !== "browser_act") return count;
  const actions = (args as { actions?: unknown } | null)?.actions;
  if (!Array.isArray(actions)) return 0;
  const actionCount =
    name === "computer_act"
      ? actions.reduce((total, action) => total + computerActionCount(action), 0)
      : actions.length;
  return actionCount > MAX_ACTIONS_PER_CALL ? count + 1 : 0;
}

/** The longer of the two runs, for the stop message. */
export function toolCallStreakLength(streak: ToolCallStreak): number {
  return Math.max(streak.count, streak.shapeCount ?? 0);
}

/**
 * `executionId`, `name` and `response` are the streak's last call, its tool and the model response
 * that made it; `results` are the distinct answers this identical run has had, up to the similar
 * limit, and `failures` how many answers in a row failed. `sameResultCount` counts the model
 * responses in a row that called only `name` and got `sameResult` back, whatever the input.
 */
export type LoopGuardStreak = ToolCallStreak & {
  executionId?: string;
  name?: string;
  response?: number;
  results?: string[];
  failures?: number;
  sameResult?: string;
  sameResultCount?: number;
};

/**
 * What the model saw: content rather than details, which can carry timings. Failures are marked
 * so a repeat of one stops sooner.
 */
export function toolResultFingerprint(result: unknown, error?: unknown): string {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  // Screen results compare by frame: their text carries the capture time.
  const frameId = (record.details as { frameId?: unknown } | undefined)?.frameId;
  const seen =
    error !== undefined
      ? error instanceof Error
        ? error.message
        : String(error)
      : typeof frameId === "string"
        ? frameId
        : "content" in record
          ? record.content
          : result;
  const failed = error !== undefined || toolResultError(result) !== undefined;
  return `${failed ? FAILED_RESULT : ""}${createHash("sha256")
    .update(JSON.stringify(withoutToolLoopWarning(seen)) ?? "")
    .digest("hex")}`;
}

/**
 * `previousResult` is the fingerprint of the streak's last call, once it has finished. A repeat
 * whose last answer is new to the run is polling something that changes, so the identical run
 * starts over from that call; answers it has seen before (a blinking cursor) keep counting. A
 * repeat stops early only when its answers keep failing. Matching calls from one model response
 * are one step, so they return the streak unchanged, and calls of one tool from one response are
 * one step of its same-result run.
 */
export function advanceToolCallLoopGuard(
  streak: LoopGuardStreak,
  name: string,
  args: unknown,
  previousResult?: string,
  response?: number,
): { streak: LoopGuardStreak; stuck: boolean } {
  // Preserve JSON's optional-field handling, then compare objects independently of field order.
  const serialized = JSON.stringify(args);
  const canonicalArgs =
    serialized === undefined ? undefined : JSON.parse(stableJsonValue(JSON.parse(serialized)));
  let next = trackToolCallStreak(streak, name, canonicalArgs);
  if (response !== undefined && response === streak.response && next.shape === streak.shape)
    return { streak, stuck: false };
  const same = next.key === streak.key;
  const seen = (same && streak.results) || [];
  const fresh = previousResult !== undefined && !seen.includes(previousResult);
  const restart = same && fresh && seen.length > 0;
  if (restart)
    next = trackToolCallStreak({ ...streak, count: 1, shapeCount: 1 }, name, canonicalArgs);
  const results = fresh
    ? [...seen, previousResult].slice(-MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS)
    : seen;
  const failures =
    same && previousResult?.startsWith(FAILED_RESULT)
      ? (restart ? 0 : (streak.failures ?? 0)) + 1
      : 0;
  const sameStep = response !== undefined && response === streak.response && name === streak.name;
  const sameResult = sameStep
    ? { sameResult: streak.sameResult, sameResultCount: streak.sameResultCount }
    : sameResultRun(streak, name, previousResult, response);
  return {
    streak: { ...next, name, response, ...(same ? { results, failures } : {}), ...sameResult },
    // The first call has no answer yet, so six identical failing calls have five failures.
    stuck:
      failures >= MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS - 1 ||
      (next.shapeCount ?? 0) >= MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS ||
      (sameResult.sameResultCount ?? 0) >= MAX_CONSECUTIVE_SIMILAR_TOOL_CALLS,
  };
}

/**
 * The same-result run after a new step: another tool or an unknown answer starts it over. A tool
 * that follows another in one response starts at zero, since that response called more than it.
 */
function sameResultRun(
  streak: LoopGuardStreak,
  name: string,
  previousResult?: string,
  response?: number,
) {
  if (name !== streak.name)
    return { sameResultCount: response !== undefined && response === streak.response ? 0 : 1 };
  if (previousResult === undefined) return { sameResultCount: 1 };
  // The previous step's answer is known now, so the run holds it and this call.
  if (streak.sameResult !== undefined && streak.sameResult !== previousResult)
    return { sameResult: previousResult, sameResultCount: 2 };
  return { sameResult: previousResult, sameResultCount: (streak.sameResultCount ?? 0) + 1 };
}

/** Recent calls kept for the cross-tool detector. Assistant text does not clear this window. */
const TOOL_LOOP_WINDOW_SIZE = 30;
/** Earlier calls kept so a revisited target still matches after the rolling window moves on. */
const TOOL_LOOP_HISTORY_SIZE = 200;
/** Repetition score that earns one warning on the tool result. */
export const TOOL_LOOP_WINDOW_WARN_AT = 12;
/** Further repetitive calls after that warning before the run stops. */
export const TOOL_LOOP_WINDOW_STOP_AFTER_WARNING = 8;
/** Consecutive progressive calls that clear the post-warning stop counter. */
export const TOOL_LOOP_PROGRESS_RESET = 4;
const SUBSTANTIAL_RESULT_CHARS = 80;
const SUBSTANTIAL_RESULT_TOKENS = 15;

const ARGUMENT_OVERLAP = 0.5;
const RESULT_NOVELTY = 0.15;
const ERROR_OUTPUT =
  /\b(?:error|timed? ?out|timeout|connection refused|refused|not found|no such file|unreachable|could not resolve|name or service not known|permission denied|failed|failure)\b/i;
const VOLATILE_RESULT =
  /\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b|\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{8,}\b|\b(?:req|request|trace|span)[-_]?[a-z0-9]+\b|\bicmp_seq[=: ]\d+\b|\btime[=: ]\d+(?:\.\d+)?\s*ms\b|\bpid[=: ]\d+\b|\b(?:count|seq|attempt|retry)[=: #]?\d+\b|\b\d+(?:\.\d+)?\s*(?:ms|secs?|seconds)\b|\/tmp\/[\w./-]+|\b[\w.-]*\d[\w.-]*\.(?:log|txt)\b/gi;
const VOLATILE_JSON_FIELD =
  /\\?"(?:pid|id|sessionId|session_id|timestamp|capturedAt|captured_at|elapsed|duration|durationMs|duration_ms)\\?"\s*:\s*(?:\\?"[^"\\]*\\?"|-?\d+(?:\.\d+)?|true|false|null)/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const URL = /\bhttps?:\/\/[^\s"'\\]+/gi;
const HOST = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi;
const PATH = /(?:\/[\w./-]+|\b[\w.-]+\/[\w./-]+|\b[\w-]+\.[a-z][a-z0-9]{0,7}\b)/gi;
const GENERIC_ACK = /^(?:ok|done|success|succeeded|completed)?$/i;
const UI_COMMAND = /\b(?:xdotool|xte|cliclick)\b/i;

type ToolLoopWindowCall = {
  name: string;
  args: unknown;
  resultText: string;
  target: string;
  measurements: number[];
  repetitive: boolean;
};

export type ToolLoopWindow = {
  calls: ToolLoopWindowCall[];
  history: ToolLoopWindowCall[];
  seenTokens: string[];
  score: number;
  warned: boolean;
  afterWarning: number;
  progressStreak: number;
  stop: boolean;
  lastTool?: string;
};

type ToolLoopTraceCall = {
  name: string;
  args: unknown;
  result?: unknown;
  error?: unknown;
};

export function emptyToolLoopWindow(): ToolLoopWindow {
  return {
    calls: [],
    history: [],
    seenTokens: [],
    score: 0,
    warned: false,
    afterWarning: 0,
    progressStreak: 0,
    stop: false,
  };
}

/** Mid-run steering keeps spin memory, and only re-arms the warning so the agent can pivot. */
export function steerToolLoopWindow(window: ToolLoopWindow): ToolLoopWindow {
  return { ...window, warned: false, afterWarning: 0, progressStreak: 0, stop: false };
}

/** Drop field order and case so reworded JSON still compares as the same call. */
export function normalizeToolArguments(args: unknown): string {
  return stableArgs(args).toLowerCase();
}

/** Hosts, addresses, URLs, paths and other distinctive argument values. */
export function extractToolResources(args: unknown): string[] {
  const text = `${normalizeToolArguments(args)} ${stringLeaves(args).join(" ")}`;
  const found = new Set<string>();
  for (const match of text.matchAll(URL)) found.add(trimResource(match[0]));
  for (const match of text.matchAll(IPV4)) found.add(match[0]);
  // Drop addresses first so dotted IP fragments are not read as hosts or file names.
  const withoutAddresses = text.replace(URL, " ").replace(IPV4, " ");
  for (const match of withoutAddresses.matchAll(HOST)) found.add(match[0].toLowerCase());
  for (const match of withoutAddresses.matchAll(PATH))
    found.add(trimResource(match[0].toLowerCase()));
  for (const leaf of stringLeaves(args)) {
    const value = leaf.trim().toLowerCase();
    if (value.length >= 4) found.add(value);
  }
  return [...found];
}

/**
 * True when two calls aim at the same target: a shared host, address, URL or path, the same
 * normalized arguments, or substantially overlapping tokens. Different targets stay distinct
 * even when the surrounding command is the same.
 */
export function toolArgumentsOverlap(
  leftName: string,
  leftArgs: unknown,
  rightName: string,
  rightArgs: unknown,
): boolean {
  const left = normalizeToolArguments(leftArgs);
  const right = normalizeToolArguments(rightArgs);
  if (left === right) return true;
  const leftPaths = filePathLeaves(leftArgs);
  const rightPaths = filePathLeaves(rightArgs);
  if (
    leftPaths.length > 0 &&
    rightPaths.length > 0 &&
    !leftPaths.some((path) => rightPaths.includes(path))
  )
    return false;
  const leftAction = actionParameters(leftName, leftArgs);
  const rightAction = actionParameters(rightName, rightArgs);
  if (
    leftAction.length > 0 &&
    rightAction.length > 0 &&
    leftAction.join("\0") !== rightAction.join("\0")
  )
    return false;
  const leftResources = extractToolResources(leftArgs);
  const rightResources = extractToolResources(rightArgs);
  if (leftResources.length > 0 && rightResources.length > 0) {
    const shared = leftResources.filter((resource) => rightResources.includes(resource));
    if (shared.length > 0) return true;
    if (leftResources.some(isTargetResource) && rightResources.some(isTargetResource)) return false;
  }
  const leftTokens = argumentTokens(`${leftName} ${left}`);
  const rightTokens = argumentTokens(`${rightName} ${right}`);
  return (
    tokenOverlap(leftTokens, rightTokens) >= ARGUMENT_OVERLAP &&
    sharedTokenCount(leftTokens, rightTokens) >= 2
  );
}

/** Stable key for the host, path, account or UI action a call is aimed at. */
export function toolCallTarget(name: string, args: unknown): string {
  const action = actionParameters(name, args);
  if (action.length > 0) return `${name}:${action.join(",")}`;
  const resources = extractToolResources(args).filter(isTargetResource).sort();
  if (resources.length > 0) return resources.join("|");
  const leaves = stringLeaves(args)
    .map((leaf) => leaf.trim().toLowerCase())
    .filter((leaf) => leaf.length >= 4)
    .sort();
  if (leaves.length > 0) return `${name}:${leaves.join("|")}`;
  return `${name}:${normalizeToolArguments(args)}`;
}

/** Result text with timestamps, frame ids and other volatile noise removed. */
export function normalizeToolResultText(result: unknown, error?: unknown): string {
  const frameId = frameIdOf(result);
  // Compare screenshots by frame before hex-hash stripping can erase the id.
  if (frameId) return `frame:${frameId.toLowerCase()}`;
  return stripStructuredVolatile(toolResultText(result, error))
    .toLowerCase()
    .replace(VOLATILE_JSON_FIELD, " ")
    .replace(VOLATILE_RESULT, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * False when the call failed, returned nothing, or only repeated content already in `seen`.
 * A single leftover volatile token is not progress; a changed size, path or host is.
 */
export function toolResultMadeProgress(
  result: unknown,
  error: unknown,
  seen: readonly string[],
): boolean {
  if (toolResultLooksFailed(result, error)) return false;
  if (pollingMadeProgress(result, seen)) return true;
  const frameId = frameIdOf(result);
  if (frameId) return !seen.includes(`frame:${frameId.toLowerCase()}`);
  const text = normalizeToolResultText(result, error);
  if (!text) return false;
  if (seen.includes(text)) return false;
  const tokens = resultTokens(text);
  if (tokens.length === 0) return false;
  const known = new Set(seen.flatMap(resultTokens));
  if (known.size === 0) return true;
  const novelTokens = tokens.filter((token) => !known.has(token));
  return novelTokens.length / tokens.length >= RESULT_NOVELTY;
}

/** Short success acks such as `ok` or empty stdout on exit 0. */
export function isGenericAck(result: unknown): boolean {
  if (toolResultLooksFailed(result, undefined)) return false;
  const text = normalizeToolResultText(result);
  if (GENERIC_ACK.test(text)) return true;
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  const stdout = typeof record.stdout === "string" ? record.stdout.trim() : "";
  const stderr = typeof record.stderr === "string" ? record.stderr.trim() : "";
  return (record.stdout !== undefined || record.stderr !== undefined) && !stdout && !stderr;
}

/**
 * Record one finished call. A call is repetitive when its arguments overlap an earlier call in
 * the window and its result made no new progress. The warning fires once; further repetitive
 * calls after that stop the run. A new user message starts a fresh window with
 * `emptyToolLoopWindow`.
 */
export function advanceToolLoopWindow(
  window: ToolLoopWindow,
  name: string,
  args: unknown,
  result?: unknown,
  error?: unknown,
): { window: ToolLoopWindow; warn: boolean; stop: boolean; repetitive: boolean } {
  if (window.stop) return { window, warn: false, stop: true, repetitive: false };
  const resultText = normalizeToolResultText(result, error);
  const target = toolCallTarget(name, args);
  const history = window.history ?? [];
  const prior = history.filter(
    (call) => call.target === target || toolArgumentsOverlap(call.name, call.args, name, args),
  );
  const revisited = prior.length > 0;
  const tokens = resultTokens(resultText);
  const substantial =
    resultText.length >= SUBSTANTIAL_RESULT_CHARS || tokens.length >= SUBSTANTIAL_RESULT_TOKENS;
  const madeProgress = toolResultMadeProgress(result, error, [
    ...prior.map((call) => call.resultText),
    ...seenTokenTexts(window.seenTokens ?? []),
  ]);
  const genericNewAction = isGenericAck(result) && !revisited && error === undefined;
  const failed = toolResultLooksFailed(result, error);
  let repetitive = false;
  if (genericNewAction) repetitive = false;
  else if (isGenericAck(result) && revisited) repetitive = true;
  else if (
    pollingMadeProgress(
      result,
      prior.map((call) => call.resultText),
    )
  )
    repetitive = false;
  else if (substantial) repetitive = !madeProgress;
  else repetitive = revisited && (failed || !madeProgress);
  const progressive = !repetitive;
  const recorded = {
    name,
    args,
    resultText,
    target,
    measurements: resultMeasurements(result, resultText),
    repetitive,
  };
  const calls = [...window.calls, recorded].slice(-TOOL_LOOP_WINDOW_SIZE);
  const nextHistory = [...history, recorded].slice(-TOOL_LOOP_HISTORY_SIZE);
  const seenTokens = [...new Set([...(window.seenTokens ?? []), ...tokens])];
  const score = progressive ? Math.max(0, (window.score ?? 0) - 1) : (window.score ?? 0) + 1;
  const warn = !window.warned && score >= TOOL_LOOP_WINDOW_WARN_AT;
  const warned = window.warned || warn;
  const progressStreak = progressive ? (window.progressStreak ?? 0) + 1 : 0;
  const afterWarning = !warned
    ? 0
    : warn
      ? 0
      : progressStreak >= TOOL_LOOP_PROGRESS_RESET
        ? 0
        : repetitive
          ? window.afterWarning + 1
          : window.afterWarning;
  const stop = warned && afterWarning >= TOOL_LOOP_WINDOW_STOP_AFTER_WARNING;
  return {
    window: {
      calls,
      history: nextHistory,
      seenTokens,
      score,
      warned,
      afterWarning,
      progressStreak: progressStreak >= TOOL_LOOP_PROGRESS_RESET ? 0 : progressStreak,
      stop,
      lastTool: name,
    },
    warn,
    stop,
    repetitive,
  };
}

/** Replay a recorded trace through the window detector. */
export function replayToolLoopWindow(trace: readonly ToolLoopTraceCall[]): {
  window: ToolLoopWindow;
  warnedAt?: number;
  stoppedAt?: number;
} {
  let window = emptyToolLoopWindow();
  let warnedAt: number | undefined;
  let stoppedAt: number | undefined;
  for (const [index, call] of trace.entries()) {
    const next = advanceToolLoopWindow(window, call.name, call.args, call.result, call.error);
    window = next.window;
    if (next.warn && warnedAt === undefined) warnedAt = index + 1;
    if (next.stop && stoppedAt === undefined) stoppedAt = index + 1;
  }
  return { window, warnedAt, stoppedAt };
}

/** Put the one-time warning on a finished tool result the model will read. */
export function withToolLoopWarning(result: unknown): unknown {
  if (!result || typeof result !== "object") return { result, notice: TOOL_LOOP_WINDOW_WARNING };
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    return {
      ...record,
      content: [...record.content, { type: "text", text: TOOL_LOOP_WINDOW_WARNING }],
    };
  }
  const notice =
    typeof record.notice === "string" && record.notice
      ? `${record.notice}\n${TOOL_LOOP_WINDOW_WARNING}`
      : TOOL_LOOP_WINDOW_WARNING;
  return { ...record, notice };
}

export function toolLoopWindowStopCount(window: ToolLoopWindow): number {
  return (window.score ?? TOOL_LOOP_WINDOW_WARN_AT) + window.afterWarning;
}

function withoutToolLoopWarning(value: unknown): unknown {
  if (typeof value === "string") return stripToolLoopWarningText(value);
  if (Array.isArray(value))
    return value
      .map(withoutToolLoopWarning)
      .filter(
        (part) => !(part && typeof part === "object" && (part as { text?: unknown }).text === ""),
      );
  if (!value || typeof value !== "object") return value;
  const record = { ...(value as Record<string, unknown>) };
  if (
    record.notice === TOOL_LOOP_WINDOW_WARNING ||
    record.notice === "" ||
    (typeof record.notice === "string" &&
      record.notice.replace(TOOL_LOOP_WINDOW_WARNING, "").trim() === "")
  )
    delete record.notice;
  else if (typeof record.notice === "string")
    record.notice = record.notice.replace(TOOL_LOOP_WINDOW_WARNING, "").trim();
  if ("content" in record) record.content = withoutToolLoopWarning(record.content);
  if ("text" in record) record.text = withoutToolLoopWarning(record.text);
  return record;
}

function stripToolLoopWarningText(text: string): string {
  const stripped = text.replaceAll(TOOL_LOOP_WINDOW_WARNING, "").trim();
  try {
    return JSON.stringify(withoutToolLoopWarning(JSON.parse(stripped)));
  } catch {
    return stripped;
  }
}

function stableArgs(args: unknown): string {
  try {
    const serialized = JSON.stringify(args);
    if (serialized === undefined) return "";
    return stableJsonValue(JSON.parse(serialized));
  } catch {
    return String(args ?? "");
  }
}

function stringLeaves(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) stringLeaves(item, into);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) stringLeaves(item, into);
  return into;
}

function trimResource(value: string): string {
  return value.replace(/[),.;]+$/g, "").toLowerCase();
}

function isTargetResource(value: string): boolean {
  return (
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) ||
    value.includes("/") ||
    value.includes(".") ||
    value.includes(":")
  );
}

function argumentTokens(text: string): string[] {
  return [
    ...new Set(
      (text.toLowerCase().match(/[a-z0-9_.:/-]+/g) ?? []).filter((token) => token.length >= 3),
    ),
  ];
}

function resultTokens(text: string): string[] {
  const ips = text.match(IPV4) ?? [];
  const words = text.replace(IPV4, " ").match(/[a-z][a-z0-9_/-]*/g) ?? [];
  return [...new Set([...ips, ...words])];
}

function seenTokenTexts(tokens: readonly string[]): string[] {
  return tokens.length > 0 ? [tokens.join(" ")] : [];
}

function stripStructuredVolatile(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.stringify(dropVolatileFields(JSON.parse(trimmed)));
  } catch {
    return text;
  }
}

function dropVolatileFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropVolatileFields);
  if (!value || typeof value !== "object") {
    if (typeof value === "string") {
      const nested = value.trim();
      if (nested.startsWith("{") || nested.startsWith("[")) {
        try {
          return JSON.stringify(dropVolatileFields(JSON.parse(nested)));
        } catch {
          return value;
        }
      }
    }
    return value;
  }
  const next: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (
      /^(?:pid|id|sessionId|session_id|timestamp|capturedAt|captured_at|elapsed|duration|durationMs|duration_ms)$/i.test(
        key,
      )
    )
      continue;
    next[key] = dropVolatileFields(nested);
  }
  return next;
}

function filePathLeaves(args: unknown): string[] {
  return [
    ...new Set(
      stringLeaves(args)
        .map((leaf) => leaf.trim().toLowerCase())
        .filter(
          (leaf) =>
            leaf.includes("/") ||
            (/^[\w.-]+\.[a-z][a-z0-9]{0,7}$/.test(leaf) && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(leaf)),
        ),
    ),
  ];
}

function frameIdOf(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const frameId = (result as { details?: { frameId?: unknown } }).details?.frameId;
  return typeof frameId === "string" && frameId ? frameId : undefined;
}

function resultMeasurements(result: unknown, text: string): number[] {
  const found = new Set<number>();
  const source = `${text} ${typeof result === "string" ? result : JSON.stringify(result ?? "")}`;
  for (const match of source.matchAll(
    /\b(?:size|bytes|bytecount|downloaded|percent|progress)"?\s*[:=]\s*(\d+(?:\.\d+)?)/gi,
  ))
    found.add(Number(match[1]));
  return [...found];
}

function pollingMadeProgress(result: unknown, seen: readonly string[]): boolean {
  const current = resultMeasurements(result, normalizeToolResultText(result));
  if (current.length === 0 || seen.length === 0) return false;
  const previous = Math.max(0, ...seen.flatMap((text) => resultMeasurements(undefined, text)));
  return Math.max(...current) > previous;
}

function actionParameters(name: string, args: unknown): string[] {
  const text = `${name} ${normalizeToolArguments(args)} ${stringLeaves(args).join(" ")}`;
  const ui =
    name === "computer_act" ||
    name === "browser_act" ||
    name === "computer_observe" ||
    UI_COMMAND.test(text);
  if (!ui) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(
    /\b(?:mousemove|click|key|type|move)\b[^a-z0-9]{0,8}([\w+.-]+)/gi,
  ))
    found.add(match[0].toLowerCase().replace(/\s+/g, " "));
  for (const match of text.matchAll(/\b\d{1,5}\b/g)) found.add(match[0]);
  for (const leaf of stringLeaves(args)) {
    const value = leaf.trim().toLowerCase();
    if (value) found.add(value);
  }
  if (args && typeof args === "object") {
    const record = args as { actions?: unknown; x?: unknown; y?: unknown; key?: unknown };
    if (record.x !== undefined) found.add(`x:${record.x}`);
    if (record.y !== undefined) found.add(`y:${record.y}`);
    if (typeof record.key === "string") found.add(`key:${record.key.toLowerCase()}`);
    if (Array.isArray(record.actions)) found.add(JSON.stringify(record.actions));
  }
  return [...found].sort();
}

function tokenOverlap(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  return sharedTokenCount(left, right) / Math.min(left.length, right.length);
}

function sharedTokenCount(left: readonly string[], right: readonly string[]): number {
  const other = new Set(right);
  return left.filter((token) => other.has(token)).length;
}

function toolResultText(result: unknown, error?: unknown): string {
  if (error !== undefined) return error instanceof Error ? error.message : String(error);
  const failure = toolResultError(result);
  if (failure !== undefined) return typeof failure === "string" ? failure : JSON.stringify(failure);
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return result == null ? "" : String(result);
  const record = result as Record<string, unknown>;
  const frameId = (record.details as { frameId?: unknown } | undefined)?.frameId;
  if (typeof frameId === "string") return frameId;
  if ("content" in record) return contentText(record.content);
  if ("stdout" in record || "stderr" in record)
    return `${record.stdout ?? ""}\n${record.stderr ?? ""}`.trim();
  return JSON.stringify(withoutToolLoopWarning(record)) ?? "";
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content) ?? "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("\n");
}

function toolResultLooksFailed(result: unknown, error?: unknown): boolean {
  if (error !== undefined || toolResultError(result) !== undefined) return true;
  const code = exitCodeOf(result);
  if (code !== undefined && code !== 0) return true;
  const text = toolResultText(result, error);
  return text.length > 0 && text.length <= 400 && ERROR_OUTPUT.test(text);
}

function exitCodeOf(result: unknown): number | undefined {
  for (const value of [result, (result as { details?: unknown } | null)?.details]) {
    if (!value || typeof value !== "object") continue;
    const { code, exitCode } = value as { code?: unknown; exitCode?: unknown };
    if (typeof code === "number") return code;
    if (typeof exitCode === "number") return exitCode;
  }
  return undefined;
}
