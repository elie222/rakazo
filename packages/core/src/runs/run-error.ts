import type { RunErrorKind } from "@rakazo/contracts";
import {
  COMPUTER_DAMAGED_ERROR,
  COMPUTER_DISK_TOO_LARGE_ERROR,
  COMPUTER_MEMORY_FULL_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_RECOVERY_REQUIRED_ERROR,
  COMPUTER_START_FAILED_ERROR,
  COMPUTER_UNRESPONSIVE_ERROR,
  isComputerAllowanceUsed,
  isDrainingModelInstance,
  providerQuotaResetAt,
  providerRateLimitResetAt,
} from "@rakazo/contracts";
import { stuckWorkStatusMessages } from "./stuck-work.js";

export const MISSING_TOOL_FINAL_RESPONSE_ERROR =
  "The tools finished, but the model did not write a final answer. Rephrase the request and try again.";

/** Resumed without its saved turn, the model did not call the action the user approved. */
export const APPROVED_ACTION_NOT_RUN_ERROR =
  "The model did not run the approved action. Try again.";

export const MODEL_OUTPUT_LIMIT_ERROR = "The model hit its output limit before writing a response.";

/** The model ran out of output tokens partway through its reply, even after continuing it. */
export const MODEL_OUTPUT_CUT_ERROR = "The model hit its output limit before finishing its reply.";

/** The bot's instructions and tools alone do not fit the selected model's context window. */
export const MODEL_CONTEXT_TOO_SMALL_ERROR =
  "This model's context window is too small. Choose another model.";

export const MODEL_REQUIRED_CONTEXT_ERROR =
  "This request is too large for the model. Send less content or choose a model with a larger context window.";

/** An MCP server asked to keep tool results whole, and one result still does not fit. */
export const VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR =
  "This server's tool result does not fit the model. Turn off Keep tool results whole for that server, or choose another model.";

/** The provider account's request budget cannot fit the agent's mandatory context. */
export const MODEL_REQUEST_LIMIT_ERROR =
  "This connection's request limit is too small. Choose another model.";

export const MISSING_MODEL_RUN_ERROR = "Connect a model in Settings before running bots.";

/** A sign-in that cannot be renewed. Worded so `isModelCredentialRejected` moves a run to its backup model. */
export const MODEL_SIGN_IN_EXPIRED_ERROR =
  "The sign-in token expired or was revoked. Connect that model provider again.";
const MODEL_SIGN_IN_EXPIRED_SUMMARY =
  "Your model provider signed you out. Sign in again to keep using it.";

/** A deployment model run while the organization has not chosen Rakazo credits. */
export const HOSTED_MODEL_CREDITS_REQUIRED_ERROR =
  "Connect your own API key in Models or choose Rakazo credits in Billing.";

/** A metered model call the organization's Rakazo credits cannot cover. */
export const MODEL_CREDITS_EXHAUSTED_ERROR =
  "Not enough model credits. Add credits in Billing or connect your own API key.";

/** A model Rakazo credits cannot price, so only the member's own key can run it. */
export const MODEL_UNPRICED_FOR_CREDITS_ERROR =
  "This model has no reliable price. Connect your own API key to use it.";

/** A plan's included credits for one kind of spend are used up for the period; bought credits lift it. */
export const BILLING_KIND_LIMIT_ERROR =
  "This plan's included usage for this is used up this month. Add credits in Billing to continue.";

/** An operator-set usage ceiling; buying credits does not lift it. */
export const MODEL_CREDIT_CAP_REACHED_ERROR = "Usage limit reached. Contact support to continue.";

/** A run in a billing organization without a paid plan, credits, or free period. */
export const MODEL_ACCESS_REQUIRED_RUN_ERROR = "Subscribe in Billing to keep running bots.";

export const RUN_ORIGIN_UNAUTHORIZED_ERROR =
  "The originating conversation no longer authorizes this task.";

/** The API rejects a send with this message until the user can reach a model. */
export const MODEL_REQUIRED_SEND_ERROR = "Connect a model to start a run.";

/** Only the structured server response enables explicit file confirmation. */
export function isImageInputConfirmation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { status?: unknown; data?: { reason?: unknown } };
  return value.status === 409 && value.data?.reason === "model_image_input_unsupported";
}

export const MODEL_IMAGE_INPUT_UNKNOWN = "Image input is not configured for this model.";

export const MODEL_IMAGE_INPUT_ERROR =
  "This model cannot read images. Choose a model that supports images.";

const MODEL_IMAGE_LIMIT_ERROR =
  "This model's image limit is {limit}. Send fewer images or choose another model.";

/** The user's own images in one request outnumber the selected model's image limit. */
export function modelImageLimitError(limit: number): string {
  return MODEL_IMAGE_LIMIT_ERROR.replace("{limit}", String(limit));
}

const MODEL_IMAGE_LIMIT = new RegExp(
  `^${MODEL_IMAGE_LIMIT_ERROR.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace("{limit}", "(\\d+)")}$`,
);

/** Recognize the send rejection across RPC errors and persisted outbox messages. */
export function isModelRequiredSendError(error: unknown): boolean {
  const message =
    typeof error === "string"
      ? error
      : error !== null && typeof error === "object" && "message" in error
        ? error.message
        : undefined;
  return typeof message === "string" && message.trim() === MODEL_REQUIRED_SEND_ERROR;
}

/** What the API itself answers for an unexpected failure. */
const INTERNAL_RUN_ERROR = "Internal server error";
// A database client error quotes the query, the server file that ran it and a source excerpt;
// a lost or refused database connection names the database host or the pool.
const DATABASE_ERROR =
  /Invalid `[^`]*` invocation|Transaction API error|Transaction already closed|\b(?:Prisma\w*|DriverAdapter)Error\b|\bDatabaseNotReachable\b|Can't reach database server|timeout exceeded when trying to connect|^Connection terminated(?: unexpectedly| due to connection timeout)?\.?$/m;
// An indented "at …" line that ends in a source location, as a JavaScript stack frame does.
const STACK_FRAME = /^\s+at\s.*(?::\d+:\d+\)?|\((?:<anonymous>|native|index \d+)\))\s*$/;
// A file on the server, never the path part of a web URL: no word character, dot or slash
// before it.
const SERVER_FILE_PATH =
  /file:\/\/\S+|(?<![\w.:/-])\/(?:[\w.@+-]+\/)+[\w@+-]+\.[a-z]{1,5}\b(?::\d+){0,2}/gi;

/**
 * The run error saved for the user's Details view and failure push. Provider messages pass
 * through; a server fault loses its stack frames and file paths, and a database error says
 * nothing of the query.
 */
export function userRunError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    (error instanceof Error && /^(?:Prisma|DriverAdapter)/.test(error.name)) ||
    DATABASE_ERROR.test(message)
  ) {
    return INTERNAL_RUN_ERROR;
  }
  const cleaned = message
    .split("\n")
    .filter((line) => !STACK_FRAME.test(line))
    .join("\n")
    .replace(SERVER_FILE_PATH, "[path]")
    .trim();
  return cleaned || INTERNAL_RUN_ERROR;
}

const MODEL_OUTPUT_RUN_ERRORS = new Set([
  MISSING_TOOL_FINAL_RESPONSE_ERROR,
  APPROVED_ACTION_NOT_RUN_ERROR,
]);
/** App advice whose fix is connecting a model. */
const MODEL_CONNECTION_RUN_ERRORS = new Set([
  MISSING_MODEL_RUN_ERROR,
  HOSTED_MODEL_CREDITS_REQUIRED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
  MODEL_UNPRICED_FOR_CREDITS_ERROR,
]);
const APP_RUN_ERRORS = new Set([
  ...MODEL_OUTPUT_RUN_ERRORS,
  ...MODEL_CONNECTION_RUN_ERRORS,
  MODEL_ACCESS_REQUIRED_RUN_ERROR,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  BILLING_KIND_LIMIT_ERROR,
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_UNRESPONSIVE_ERROR,
  COMPUTER_START_FAILED_ERROR,
  COMPUTER_MEMORY_FULL_ERROR,
  COMPUTER_DAMAGED_ERROR,
  COMPUTER_DISK_TOO_LARGE_ERROR,
  COMPUTER_RECOVERY_REQUIRED_ERROR,
  RUN_ORIGIN_UNAUTHORIZED_ERROR,
  ...stuckWorkStatusMessages(),
]);

/** Failures of the deployment itself, which nothing the user changes would fix. */
const SERVER_RUN_ERRORS = new Set([
  INTERNAL_RUN_ERROR,
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_UNRESPONSIVE_ERROR,
  COMPUTER_START_FAILED_ERROR,
  ...stuckWorkStatusMessages(),
]);

export function isServerRunError(error: string): boolean {
  return SERVER_RUN_ERRORS.has(error.trim());
}

export const RUN_ERROR_LIMIT_MESSAGES = {
  key: {
    none: "{provider} key hit its limit.",
    daily: "{provider} key hit its daily limit.",
    weekly: "{provider} key hit its weekly limit.",
    monthly: "{provider} key hit its monthly limit.",
  },
  credit: {
    none: "{provider} reached its credit limit.",
    daily: "{provider} reached its daily credit limit.",
    weekly: "{provider} reached its weekly credit limit.",
    monthly: "{provider} reached its monthly credit limit.",
  },
  spending: {
    none: "{provider} reached its spending limit.",
    daily: "{provider} reached its daily spending limit.",
    weekly: "{provider} reached its weekly spending limit.",
    monthly: "{provider} reached its monthly spending limit.",
  },
} as const;

export type RunErrorTranslator = (
  message: string,
  values?: Record<string, string | number>,
) => string;

const english: RunErrorTranslator = (message, values) =>
  message.replace(/\{(\w+)\}/g, (match, key: string) => String(values?.[key] ?? match));

export type ModelBackupOutcome = {
  provider: string;
  modelId: string;
  status: "failed" | "skipped";
  reason: string;
};

/** Persist fallback outcomes with the original failure, without changing provider diagnostics. */
export function modelFallbackFailure(primaryError: string, backups: ModelBackupOutcome[]): string {
  return JSON.stringify({ modelFallbackVersion: 1, primaryError, backups });
}

/** Read a persisted fallback failure back into its parts; any other text returns undefined. */
export function parseModelFallbackFailure(
  details: string,
): { primaryError: string; backups: ModelBackupOutcome[] } | undefined {
  const record = asRecord(parseJson(details.trim()));
  if (
    record.modelFallbackVersion !== 1 ||
    typeof record.primaryError !== "string" ||
    !Array.isArray(record.backups) ||
    record.backups.length === 0
  ) {
    return undefined;
  }
  const backups: ModelBackupOutcome[] = [];
  for (const item of record.backups) {
    const { provider, modelId, reason, status } = asRecord(item);
    if (
      typeof provider !== "string" ||
      typeof modelId !== "string" ||
      typeof reason !== "string" ||
      (status !== "failed" && status !== "skipped")
    )
      return undefined;
    backups.push({ provider, modelId, status, reason });
  }
  return { primaryError: record.primaryError, backups };
}

/**
 * Fixed failure strings from the model runtime's stop-reason mapping (including a stop reason
 * it does not know yet, such as Gemini's MALFORMED_RESPONSE, and a refusal), from Anthropic's
 * policy blocks, from a gateway passing on a bare safety finish reason, and from provider APIs
 * that reject a model's malformed tool call or empty reply. Never matched against model prose.
 */
const MODEL_OUTPUT_FAILURE =
  /^(?:Provider (?:finish_reason|stopped with): |Unhandled stop reason: |Provider returned an empty response\b|[Tt]ool call validation failed\b|Parsing failed\. The model generated output that could not be parsed\b|Upstream request failed: \[api_error\] Upstream response was not valid JSON\b|The model refused to complete the request\b|(?:Codex error: )?This content was flagged for possible cybersecurity risk\b|Cyber safeguards flagged this message\b|This request triggered cyber-related safeguards\b|(?:SAFETY|BLOCKLIST|PROHIBITED_CONTENT|SPII|RECITATION|IMAGE_(?:SAFETY|PROHIBITED_CONTENT|RECITATION))$|This request (?:triggered restrictions on [^\n.]{1,80} and )?was blocked (?:under|as it seems to violate) Anthropic's |(?:[\w.]+Error: )?unexpected tokens remaining in message header:|(?:Input|Output)(?: text| image)? data may contain inappropriate content\b)/;

/**
 * Provider and gateway wordings for a tool call whose arguments were not valid JSON. The
 * provider rejected the model's own output, so the runtime never received a call it could
 * validate or repair. The runtime also retries a model step that fails this way.
 */
const MALFORMED_TOOL_CALL_ARGUMENTS =
  /^(?:Model returned invalid JSON arguments for (?:function|tool)\b|Invalid JSON arguments for function call\b|invalid function arguments json string\b|Failed to parse (?:tool|function) call arguments\b|Failed to parse function arguments\b)/i;

/** An HTTP status or provider label wrapped around a provider error's own message. */
const PROVIDER_ERROR_PREFIX =
  /^(?:[^\n():]{1,60} (?:API )?error \(\d{3}\):\s*|\d{3}(?:\s*:\s*|\s+))/i;

/** Whether provider details say the model's tool-call arguments were not valid JSON. */
export function isMalformedToolCallArguments(details: string): boolean {
  const text = details.trim().replace(PROVIDER_ERROR_PREFIX, "");
  if (MALFORMED_TOOL_CALL_ARGUMENTS.test(text)) return true;
  const record = asRecord(parseJson(text));
  const message = asRecord(record.error).message ?? record.message;
  return typeof message === "string" && MALFORMED_TOOL_CALL_ARGUMENTS.test(message);
}

/**
 * The unusable answers the same model often gets right on a second try. Any other one, such as a
 * refusal, a content filter or a reason not listed here, is expected to fail the same way.
 */
const MODEL_GARBLED_OUTPUT =
  /^(?:(?:Provider (?:finish_reason|stopped with)|Unhandled stop reason): (?:MALFORMED_(?:RESPONSE|FUNCTION_CALL)|(?:network_)?error)$|Provider returned an empty response\b|[Tt]ool call validation failed\b|Parsing failed\. The model generated output that could not be parsed\b|Upstream request failed: \[api_error\] Upstream response was not valid JSON\b|(?:[\w.]+Error: )?unexpected tokens remaining in message header:)/;

/** The provider's own rules refused this request; the same one is refused again. */
const MODEL_REQUEST_BLOCKED = /^(?:Codex error: )?Request blocked\.?$/i;

/** The provider cut off the model's reply, such as a half-written tool call, at its output limit. */
const MODEL_OUTPUT_LIMIT_REACHED = /\bcut ?off by max_(?:completion_|output_)?tokens\b/i;

/**
 * Fetch refuses to send a key that is not a valid header value, such as one pasted with a code
 * sample around it or with non-Latin characters. Its message quotes the key, so it is checked
 * before anything reads that text.
 */
const MALFORMED_KEY_HEADER =
  /^(?:TypeError: )?(?:Headers\.append: "[\s\S]*" is an invalid header value\.|Cannot convert argument to a ByteString because the character at index \d+ has a value of \d+ which is greater than 255\.)$/;

/** The provider says the selected model is gone or cannot serve this kind of request. */
const MODEL_UNAVAILABLE =
  /^(?:unsupported|unknown|unrecognized)[ _-]model\b(?![ :]+(?:parameters?|fields?|options?|settings?)\b)|\bmodel\b(?:(?!\.\s)[\s\S]){0,80}?\b(?:not found|does not exist|unavailable|not available|not supported|isn['\u2019]t supported|(?:is|has been) deprecated|does(?: not|n['\u2019]t) support|requires the use of|requires [\w -]{1,30}\bregions?|is hosted outside\b|is not a chat model|only supports (?:the )?(?:\/|[\w ./-]{1,40}\b(?:endpoint|API)\b))|\bnot supported (?:with|by|for) (?:this|the) model\b|^feature 'tool calls' is not (?:currently )?supported\b|^Invalid inference request\. Check the model's supported parameters\b|\bDEGRADED function cannot be invoked\b|\bthe provided model identifier is invalid\b/i;

const PROVIDER_CONTEXT_OVERFLOW =
  /context[_ -](?:length|size|window)|maximum context|exceeds the model context|prompt is too long|too many (?:tokens|images)|request too large/i;

const EXPLICIT_SIZE_REFUSAL =
  /^(?:context_(?:length|size|window)_(?:exceeded|overflow)|exceed_context_size_error|(?:input|prompt)_too_long|request_too_large|too_many_images)$/i;
const STATUSLESS_CONTEXT_REFUSAL = /^(?:the )?prompt is too long\b/i;
const PROVIDER_RATE_LIMIT =
  /rate[_ -]limit|too many requests|tokens? per (?:minute|second)|resource[_ ]?exhausted|request limit reached/i;
const PROVIDER_QUOTA_SIGNAL = /\b(?:quota|credits?|billing)\b|insufficient[_ ](?:quota|balance)/i;

const PROVIDER_LIMIT_SUMMARIES = {
  request:
    "The model provider rejected the request as too large. Send less content or choose another model.",
  context:
    "This conversation is too long for the model. Retrying won't help. Start a new chat or shorten your message.",
  output: MODEL_CONTEXT_TOO_SMALL_ERROR,
} as const;

function isOutputLimitParam(value: unknown): boolean {
  return typeof value === "string" && /^max_(?:completion_|output_)?tokens$/.test(value);
}

export type RunErrorRecovery = "connection" | "signIn" | "model" | "plan";

/**
 * Whether a failed reply the server allows to run again should offer that. A failure with a fix
 * offers only the fix, since the same reply would fail the same way. An unusable answer or an overloaded
 * provider can recover on retry or with another model.
 */
export function runErrorOffersRetry(error: { recovery?: RunErrorRecovery; retryMayHelp?: true }) {
  return !error.recovery || error.retryMayHelp === true;
}

/** Whether switching to a backup model (or another model in the picker) can recover from this error. */
export function runErrorOffersModelFallback(error: {
  kind?: RunErrorKind;
  recovery?: RunErrorRecovery;
}): boolean {
  if (error.recovery === "plan") return false;
  if (error.recovery === "model" || error.recovery === "connection" || error.recovery === "signIn")
    return true;
  return (
    error.kind === "credit" ||
    error.kind === "spending" ||
    error.kind === "rate" ||
    error.kind === "key" ||
    error.kind === "model" ||
    error.kind === "context" ||
    error.kind === "auth"
  );
}

export function isPausedModelEndpoint(status: number | undefined, message: string | undefined) {
  return status === 409 && /\bendpoint is paused\b/i.test(message ?? "");
}

/**
 * Keep provider diagnostics available without exposing them in the visible summary. `recovery`
 * is the one action that fixes the failure: "connection" opens the model connections (a
 * rejected or capped key, or no model at all), "signIn" renews the connection whose sign-in
 * expired, "model" picks another model (a provider out
 * of quota or credits, refusing the model to the account, or unable to serve it), and "plan"
 * opens billing (computer hours spent). Transient failures carry none: their summary already
 * says to try again.
 */
export function normalizeRunError(
  details: string,
  translate: RunErrorTranslator = english,
  locale = "en-US",
  now = Date.now(),
): {
  summary: string;
  details: string;
  recovery?: RunErrorRecovery;
  /** Retrying the same model may work even when another recovery action is offered. */
  retryMayHelp?: true;
  resetAt?: number;
  kind?: RunErrorKind;
  period?: "none" | "daily" | "weekly" | "monthly";
  /** The provider's HTTP status, when it reported one. */
  status?: number;
  /** The provider's own message, unwrapped from its JSON envelope. */
  providerMessage?: string;
} {
  const trimmed = details.trim();
  if ([MODEL_IMAGE_INPUT_ERROR, MODEL_IMAGE_INPUT_UNKNOWN].includes(trimmed)) {
    return {
      summary: translate(trimmed),
      details,
      recovery: "model",
      kind: "model",
    };
  }
  const imageLimit = MODEL_IMAGE_LIMIT.exec(trimmed)?.[1];
  if (imageLimit !== undefined) {
    return {
      summary: translate(MODEL_IMAGE_LIMIT_ERROR, { limit: Number(imageLimit) }),
      details,
      recovery: "model",
      kind: "context",
    };
  }
  const fallback = parseModelFallbackFailure(trimmed);
  if (fallback) {
    // The details below list every model's failure, so the primary's message alone would hide them.
    const { providerMessage: _primaryMessage, ...primary } = normalizeRunError(
      fallback.primaryError,
      translate,
      locale,
      now,
    );
    const failed = fallback.backups.some((item) => item.status === "failed");
    const skipped = fallback.backups.some((item) => item.status === "skipped");
    const message = failed
      ? skipped
        ? "{summary} Backup models failed or were unavailable for this request."
        : "{summary} Your backup models also failed."
      : "{summary} No backup model was usable for this request.";
    return {
      ...primary,
      summary: translate(message, { summary: primary.summary }),
      // One diagnostic line per model instead of the persisted JSON envelope.
      details: [
        fallback.primaryError,
        ...fallback.backups.map((item) => `${item.provider} ${item.modelId}: ${item.reason}`),
      ].join("\n"),
    };
  }
  if (isComputerAllowanceUsed(trimmed)) return { summary: details, details, recovery: "plan" };
  if (trimmed === MODEL_SIGN_IN_EXPIRED_ERROR) {
    return { summary: translate(MODEL_SIGN_IN_EXPIRED_SUMMARY), details, recovery: "signIn" };
  }
  // Preserve only known recovery advice: provider diagnostics can also be plain text.
  if (APP_RUN_ERRORS.has(trimmed)) {
    return MODEL_OUTPUT_RUN_ERRORS.has(trimmed)
      ? { summary: details, details, kind: "output" }
      : MODEL_CONNECTION_RUN_ERRORS.has(trimmed)
        ? { summary: translate(trimmed), details, recovery: "connection" }
        : { summary: details, details };
  }
  if (trimmed === INTERNAL_RUN_ERROR) {
    return { summary: translate("Something went wrong. Try again."), details };
  }
  if (trimmed === MODEL_OUTPUT_CUT_ERROR) {
    return {
      summary: translate(MODEL_OUTPUT_CUT_ERROR),
      details,
      recovery: "model",
      kind: "output",
    };
  }
  if (
    trimmed === MODEL_CONTEXT_TOO_SMALL_ERROR ||
    trimmed === MODEL_REQUEST_LIMIT_ERROR ||
    trimmed === VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR
  ) {
    return {
      summary: translate(trimmed),
      details,
      recovery: "model",
      kind: "context",
    };
  }
  if (
    trimmed === MODEL_REQUIRED_CONTEXT_ERROR ||
    trimmed === "Required context exceeds the model context budget"
  ) {
    return {
      summary: translate(MODEL_REQUIRED_CONTEXT_ERROR),
      details,
      recovery: "model",
      kind: "context",
    };
  }
  if (MALFORMED_KEY_HEADER.test(trimmed)) {
    return {
      summary: translate("{provider} rejected the API key. Check your connection settings.", {
        provider: translate("Your model provider"),
      }),
      details,
      recovery: "connection",
      kind: "auth",
    };
  }
  if (/^Azure OpenAI base URL is required\b/i.test(trimmed)) {
    return {
      summary: translate("{provider} rejected the API key. Check your connection settings.", {
        provider: translate("Your model provider"),
      }),
      details,
      recovery: "connection",
      kind: "auth",
    };
  }
  const parsed = readProviderError(trimmed);
  const { record, payload, message, status } = parsed;
  const limit = providerRequestLimit(parsed);
  if (limit !== undefined) {
    return {
      summary: translate(PROVIDER_LIMIT_SUMMARIES[limit]),
      details,
      recovery: "model",
      kind: "context",
      status,
      providerMessage: message,
    };
  }
  if (MODEL_REQUEST_BLOCKED.test(message)) {
    return {
      summary: translate(
        "The model provider blocked this request. Rephrase it or choose another model.",
      ),
      details,
      recovery: "model",
      kind: "output",
      ...(status !== undefined ? { status } : {}),
      providerMessage: message,
    };
  }
  const malformedToolCall =
    isMalformedToolCallArguments(message) ||
    (message !== trimmed && isMalformedToolCallArguments(trimmed));
  // Output diagnostics can quote generated text that mentions a timeout or a quota.
  if (
    trimmed === MODEL_OUTPUT_LIMIT_ERROR ||
    MODEL_OUTPUT_FAILURE.test(trimmed) ||
    MODEL_OUTPUT_FAILURE.test(message) ||
    malformedToolCall ||
    // The provider's content filter refused the conversation.
    payload.code === "data_inspection_failed"
  ) {
    return {
      summary: translate("The model returned an unusable response. Try again."),
      details,
      recovery: "model",
      kind: "output",
      // A reply cut at the output limit would be cut there again.
      ...((malformedToolCall || MODEL_GARBLED_OUTPUT.test(message)) &&
      payload.code !== "data_inspection_failed" &&
      !MODEL_OUTPUT_LIMIT_REACHED.test(message)
        ? { retryMayHelp: true as const }
        : {}),
      ...(status !== undefined ? { status } : {}),
      providerMessage: message,
    };
  }
  const metadata = asRecord(payload.metadata ?? record.metadata);
  const signals = [
    message,
    diagnosticSignal(metadata),
    diagnosticSignal(payload.details),
    ...[payload.type, payload.code, payload.status, payload.param].filter(
      (value) => typeof value === "string" || typeof value === "number",
    ),
  ].join(" ");
  const provider = /\bopenrouter\b|openrouter_/i.test(signals)
    ? translate("Your OpenRouter")
    : /\bopenai\b|openai_/i.test(signals)
      ? translate("Your OpenAI")
      : /\banthropic\b|anthropic_/i.test(signals)
        ? translate("Your Anthropic")
        : translate("Your model provider");

  let resetAt: number | undefined;
  let kind: RunErrorKind | undefined;
  let period: "none" | "daily" | "weekly" | "monthly" | undefined;
  let recovery: RunErrorRecovery | undefined;
  let retryMayHelp = false;
  let summary = translate("The model provider returned an error.");
  const financialQuota =
    /insufficient[_ ](?:quota|balance)|(?<![a-z])current[_ ]quota|credits?|funds|spend|budget|billing|openrouter_key_limit/i.test(
      signals,
    );
  // A 429 that resets hours from now is a quota to wait out, not a short rate window.
  const quotaResetAt = status === 429 ? providerQuotaResetAt(trimmed, now) : undefined;
  if (status === 429 && payload.code === "model_cooldown") {
    kind = "rate";
    resetAt = providerRateLimitResetAt(trimmed, now);
    summary = resetAt
      ? translate("This model is temporarily unavailable. Try again after {time}.", {
          time: new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "long",
          }).format(resetAt),
        })
      : translate("{provider} is rate limiting requests. Try again shortly.", { provider });
  } else if (isPausedModelEndpoint(status, message)) {
    recovery = "model";
    kind = "model";
    summary = translate(
      "The model endpoint is paused. Resume it with your provider or choose another model.",
    );
  } else if (
    quotaResetAt === undefined &&
    (status === 429 || PROVIDER_RATE_LIMIT.test(signals)) &&
    // OpenAI's per-minute limits link to billing as a way to raise them.
    (!financialQuota || /\b(?:rpm|tpm)\b/i.test(signals))
  ) {
    kind = "rate";
    summary = translate("{provider} is rate limiting requests. Try again shortly.", { provider });
  } else if (
    status === 402 ||
    quotaResetAt !== undefined ||
    /\b(?:daily|weekly|monthly|usage)[\s\S]{0,30}limit|(?<![a-z])current[_ ]quota|\b(?:quota|insufficient[_ ](?:quota|credits?|funds|balance)|credit[_ ]balance|(?:no|out of|more|any) credits?)\b|(?:key|credit|spend|spending|budget|billing)[\s\S]{0,40}(?:limit|exceed|exhaust|insufficient)|(?:limit|insufficient)[\s\S]{0,30}(?:credit|spend|budget)|\blimit exceeded\b[\s\S]{0,120}\bupgrade to a paid account\b/i.test(
      signals,
    )
  ) {
    // "Monthly included credits" in an upsell names no limit period.
    const limitPeriod = message.match(
      /\b(daily|weekly|monthly)\b(?:\s+\w+){0,2}\s+(?:limit|quota|cap|budget)|\b(?:limit|quota)\b[^.]{0,20}?\b(daily|weekly|monthly)\b|\bper[ -](day)\b/i,
    );
    // Some envelopes name the period in a top-level or metadata `limit` field instead.
    const limit = payload.limit ?? metadata.limit;
    const namedPeriod =
      typeof limit === "string" ? /^(daily|weekly|monthly)$/i.exec(limit)?.[1] : undefined;
    period = limitPeriod?.[3]
      ? "daily"
      : (((limitPeriod?.[1] ?? limitPeriod?.[2] ?? namedPeriod)?.toLowerCase() as
          | "daily"
          | "weekly"
          | "monthly"
          | undefined) ?? "none");
    // OpenRouter names the limit that tripped. "Make sure your key is on the correct account"
    // in a credit error is not a key limit.
    const limitSource = typeof metadata.limit_source === "string" ? metadata.limit_source : "";
    kind = (
      limitSource
        ? /key_limit/.test(limitSource)
        : /key[_ ]limit|\bkey\b[^.]{0,30}\blimit\b/i.test(signals)
    )
      ? "key"
      : /credit|insufficient_quota|free[_ -]tier/i.test(signals)
        ? "credit"
        : "spending";
    // A capped key is fixed by connecting another; an account out of money or quota is not, but
    // another model keeps the user going.
    recovery = kind === "key" ? "connection" : "model";
    summary = translate(RUN_ERROR_LIMIT_MESSAGES[kind][period], { provider });
    const reset =
      message.match(
        /\bresets?(?:\s+(?:at|on))?\s*(?:[:=]\s*)?(\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?)/i,
      )?.[1] ??
      metadata.reset_at ??
      metadata.reset ??
      payload.reset_at ??
      payload.reset;
    if (typeof reset === "string" && /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z)?$/.test(reset)) {
      const date = new Date(reset);
      if (
        date.getUTCFullYear() === Number(reset.slice(0, 4)) &&
        date.getUTCMonth() + 1 === Number(reset.slice(5, 7)) &&
        date.getUTCDate() === Number(reset.slice(8, 10)) &&
        date.getTime() > now
      ) {
        resetAt = date.getTime();
      }
    }
    resetAt ??= quotaResetAt;
    if (resetAt !== undefined) {
      summary = translate("{summary} Resets {date}.", {
        summary,
        date: new Intl.DateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        }).format(resetAt),
      });
    }
  } else if (isOutputLimitParam(payload.param)) {
    // The model's own output cap is below what every run asks for, so retrying cannot help.
    recovery = "model";
    kind = "context";
    summary = translate(PROVIDER_LIMIT_SUMMARIES.output);
  } else if (PROVIDER_CONTEXT_OVERFLOW.test(signals)) {
    recovery = "model";
    kind = "context";
    summary = translate(PROVIDER_LIMIT_SUMMARIES.context);
  } else if (status === 429) {
    kind = "rate";
    summary = translate("{provider} is rate limiting requests. Try again shortly.", { provider });
  } else if (
    status === 401 ||
    // A personal access token pasted where the provider only accepts its own sign-in token.
    (!(status !== undefined && status >= 500) &&
      /\bpersonal access tokens are not supported\b/i.test(signals)) ||
    ((status === 403 ||
      /(?:invalid|incorrect)[_ -](?:api[_ -])?key|api[_ -]?key[_ -](?:invalid|expired)|authentication_error|\bauthentication token (?:has|is) expired\b|\binvalidated oauth token\b|\bapi key is not scoped to a workspace\b/i.test(
        signals,
      )) &&
      /auth|unauthorized|invalid|key/i.test(signals))
  ) {
    recovery = "connection";
    kind = "auth";
    summary = translate("{provider} rejected the API key. Check your connection settings.", {
      provider,
    });
  } else if (
    status === 403 ||
    payload.code === "model_terms_required" ||
    (status === 400 && /^Model \S+ (?:is not|isn['’]t) included in /i.test(message)) ||
    (!(status !== undefined && status >= 500) &&
      (/\b(?:trains?|training) on (?:request|prompt|user|your) data\b/i.test(message) ||
        /\brequires? beta access\b/i.test(message)))
  ) {
    // The key works, but the provider refuses this model to the account or plan, serves it
    // only inside its own apps, or the account's privacy settings exclude models that train on
    // what they are sent.
    recovery = "model";
    kind = "access";
    summary = translate("{provider} denied access to this model.", { provider });
  } else if (
    status === 404 ||
    status === 410 ||
    payload.param === "model" ||
    /model[_ -]not[_ -](?:found|supported)/i.test(signals) ||
    (!(status !== undefined && status >= 500) && MODEL_UNAVAILABLE.test(message))
  ) {
    recovery = "model";
    kind = "model";
    summary = translate("{provider} can't run this model.", { provider });
  } else if (
    status === 502 ||
    status === 503 ||
    status === 529 ||
    (status === undefined && isDrainingModelInstance(signals)) ||
    /overload|over capacity|temporarily unavailable|service unavailable/i.test(signals)
  ) {
    recovery = "model";
    retryMayHelp = true;
    summary = translate("{provider} is overloaded right now. Try again in a moment.", { provider });
  } else if (
    // The provider SDKs report a refused or unresolvable host as a bare "Connection error.".
    /^connection error\.?$/i.test(message.trim()) ||
    UNREACHABLE_MODEL_SERVER.test(signals) ||
    // A gateway's own answer can quote its upstream's connect timeout; that gateway was reached.
    (status === undefined && CONNECT_TIMEOUT.test(signals))
  ) {
    summary = translate("{provider} couldn't be reached. Check that it's running.", { provider });
  } else if (
    status === 408 ||
    status === 504 ||
    /timed?[_ -]?out|timeout|ETIMEDOUT|stream ended|\bterminated\b|socket hang up|ECONNRESET|connection reset|fetch failed|network error/i.test(
      signals,
    )
  ) {
    summary = translate("{provider} took too long to respond. Try again.", { provider });
  } else if (
    status === 400 &&
    payload.type === "invalid_request_error" &&
    /^Invalid effort level\b/i.test(message)
  ) {
    // The organization caps the thinking effort below the one chosen for this model.
    recovery = "model";
  } else if (
    status === 400 &&
    message === "Provider returned error" &&
    typeof metadata.provider_name === "string" &&
    metadata.provider_name.trim() !== ""
  ) {
    // A gateway's named upstream refused the request; another model avoids that upstream.
    recovery = "model";
  } else if (MODEL_OUTPUT_LIMIT_REACHED.test(message)) {
    recovery = "model";
    kind = "output";
    summary = translate("The model returned an unusable response. Try again.");
  }
  return {
    summary,
    details,
    ...(kind ? { kind } : {}),
    ...(period ? { period } : {}),
    ...(recovery ? { recovery } : {}),
    ...(retryMayHelp ? { retryMayHelp: true as const } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(status !== undefined ? { status } : {}),
    providerMessage: message,
  };
}

const GENERIC_PROVIDER_MESSAGE =
  /^(?:unauthorized|forbidden|bad request|not found|internal server error|service unavailable|bad gateway|gateway timeout|too many requests|provider returned error|connection error|request timed out|timed out|timeout|terminated|fetch failed|network error|socket hang up)\.?$/i;

const TRANSPORT_OR_OVERLOAD_MESSAGE =
  /\b(?:ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|ECONNRESET|UND_ERR_CONNECT_TIMEOUT)\b|overload|over capacity|temporarily unavailable|service unavailable|timed?[_ -]?out|connection refused|connection reset|socket hang up/i;

const INLINE_HEADLINE_MAX_LENGTH = 160;

type RunErrorDisplay = {
  /** Primary text shown immediately to the user. */
  headline: string;
  /** True only when Details holds extra information not already visible inline. */
  hasMoreDetails: boolean;
};

/**
 * Pick the clearest immediate headline for a run error and whether a Details disclosure adds
 * anything beyond what is already visible inline.
 */
export function runErrorDisplay(
  error:
    | Pick<
        ReturnType<typeof normalizeRunError>,
        "summary" | "details" | "providerMessage" | "kind" | "resetAt" | "recovery" | "retryMayHelp"
      >
    | null
    | undefined,
): RunErrorDisplay | null {
  if (!error) return null;
  const raw = error.providerMessage?.replace(/\s+/g, " ").trim() ?? "";
  const isRawEnvelope = /^[[{<]/.test(raw);
  const hasUrl = /https?:\/\//i.test(raw);
  const isMultiLineFallback = !error.providerMessage && error.details.includes("\n");
  const isCleanProviderMessage =
    raw.length > 0 &&
    !isRawEnvelope &&
    !hasUrl &&
    !GENERIC_PROVIDER_MESSAGE.test(raw) &&
    !TRANSPORT_OR_OVERLOAD_MESSAGE.test(raw) &&
    raw.length <= INLINE_HEADLINE_MAX_LENGTH;

  // Promote a clean, specific provider message to the headline when our summary is a generic
  // wrapper (auth, model/access, credit/spending without a reset date, or unclassified errors).
  const preferProviderHeadline =
    isCleanProviderMessage &&
    error.resetAt === undefined &&
    error.retryMayHelp !== true &&
    (error.kind === undefined ||
      error.kind === "auth" ||
      error.kind === "model" ||
      error.kind === "access" ||
      error.kind === "credit" ||
      error.kind === "spending" ||
      error.kind === "key");

  if (preferProviderHeadline) {
    return { headline: raw, hasMoreDetails: false };
  }

  const hasMoreDetails =
    isMultiLineFallback || isRawEnvelope || hasUrl || raw.length > INLINE_HEADLINE_MAX_LENGTH;

  return { headline: error.summary, hasMoreDetails };
}

const UNREACHABLE_MODEL_SERVER =
  /ECONNREFUSED|connection refused|ENOTFOUND|getaddrinfo|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN/i;
// undici's code when the server never accepted the connection, so it was not slow to answer.
const CONNECT_TIMEOUT = /\bUND_ERR_CONNECT_TIMEOUT\b/;

/** The error names a transport code for a connection the model server never accepted. */
export function isUnreachableModelServerError(message: string): boolean {
  return UNREACHABLE_MODEL_SERVER.test(message) || CONNECT_TIMEOUT.test(message);
}

/** Read request rejection signals without formatting provider metadata or user guidance. */
export function providerRejection(details: string) {
  const parsed = readProviderError(details.trim());
  return {
    status: parsed.status,
    requestLimit: providerRequestLimit(parsed),
    pausedEndpoint: isPausedModelEndpoint(parsed.status, parsed.message),
  };
}

/** A skipped backup never received the request. */
export function modelBillingFailure(
  error: string | null | undefined,
): "primary" | "backup" | undefined {
  if (error) {
    const fallback = parseModelFallbackFailure(error);
    if (providerRejection(fallback?.primaryError ?? error).status === 402) return "primary";
    if (
      fallback?.backups.some(
        (b) => b.status === "failed" && providerRejection(b.reason).status === 402,
      )
    )
      return "backup";
  }
  return undefined;
}

function providerRequestLimit({
  status,
  message,
  payload,
  record,
}: ReturnType<typeof readProviderError>): keyof typeof PROVIDER_LIMIT_SUMMARIES | undefined {
  if (status === 413) return "request";
  if (status !== undefined && status !== 400 && status !== 422) return undefined;

  const raw = asRecord(payload.metadata ?? record.metadata).raw;
  const upstream = asRecord(raw);
  const diagnostics = [payload, upstream, asRecord(upstream.error)];
  if (diagnostics.some(({ param }) => isOutputLimitParam(param))) return "output";

  const codes = diagnostics
    .flatMap(({ code, type }) => [code, type])
    .filter((value): value is string => typeof value === "string");
  if (codes.some((value) => EXPLICIT_SIZE_REFUSAL.test(value))) return "context";

  const messages = [message, raw, ...diagnostics.map((item) => item.message)].filter(
    (value): value is string => typeof value === "string",
  );
  if (
    messages.some((value) => MALFORMED_TOOL_CALL_ARGUMENTS.test(value)) ||
    [...codes, ...messages].some(
      (value) => PROVIDER_RATE_LIMIT.test(value) || PROVIDER_QUOTA_SIGNAL.test(value),
    )
  )
    return undefined;
  const pattern = status === undefined ? STATUSLESS_CONTEXT_REFUSAL : PROVIDER_CONTEXT_OVERFLOW;
  if (messages.some((value) => pattern.test(value))) return "context";
}

function readProviderError(trimmed: string) {
  // "429: {...}", "HTTP 503 unavailable", or the model runtime's "<provider> API error (429): {...}".
  const prefix = trimmed.match(
    /^(?:[^\n():]{1,60} API error \((\d{3})\):\s*|(?:HTTP\s+)?(\d{3})(?:\s*:\s*|\s+|$))/i,
  );
  const body = trimmed.slice(prefix?.[0].length ?? 0);
  const record = asRecord(parseJson(body));
  const error = asRecord(record.error);
  let payload = Object.keys(error).length ? error : record;
  // Gateways in front of Google pass Google's own error envelope as a JSON string message.
  const wrapped =
    typeof payload.message === "string" ? asRecord(asRecord(parseJson(payload.message)).error) : {};
  if (Object.keys(wrapped).length) payload = wrapped;
  const message = typeof payload.message === "string" ? payload.message : body;
  const status =
    [
      prefix?.[1],
      prefix?.[2],
      record.status,
      record.code,
      error.status,
      payload.status,
      payload.code,
      payload.httpCode,
    ]
      .filter((value) => typeof value === "string" || typeof value === "number")
      .map(Number)
      .find((value) => Number.isInteger(value) && value >= 100 && value <= 599) ??
    // Bedrock names its modeled exception instead of reporting the HTTP status.
    (/^AccessDeniedException\b/.test(trimmed) ? 403 : undefined);
  return { record, payload, message, status };
}

/** Provider JSON can be deeper than the serializer's stack. Keep the rest of the diagnosis. */
function diagnosticSignal(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch (error) {
    if (error instanceof RangeError) return "";
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Plain text is handled by the caller; malformed HTTP envelopes still get a safe summary.
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
