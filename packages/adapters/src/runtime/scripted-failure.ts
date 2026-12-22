import {
  APPROVED_ACTION_NOT_RUN_ERROR,
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_REQUEST_LIMIT_ERROR,
  MODEL_SIGN_IN_EXPIRED_ERROR,
  modelFallbackFailure,
} from "@rakazo/core";

/**
 * The error a failing run throws; "overloaded" sends the body Anthropic returns with a 529 and
 * "unreachable" sends what the provider SDKs report when nothing listens at the base URL.
 */
export function scriptedFailure(prompt: string): string {
  if (/\bfixed context\b/i.test(prompt)) return MODEL_CONTEXT_TOO_SMALL_ERROR;
  if (/\bconnection request limit\b/i.test(prompt)) return MODEL_REQUEST_LIMIT_ERROR;
  if (/\bunrun approval\b/i.test(prompt)) return APPROVED_ACTION_NOT_RUN_ERROR;
  if (/\bcut reply\b/i.test(prompt)) return MODEL_OUTPUT_CUT_ERROR;
  if (/\bunreachable\b/i.test(prompt)) return "Connection error.";
  if (/\bout of credits\b/i.test(prompt)) {
    return '402: {"message":"You have no credits remaining. Add credits to continue."}';
  }
  if (/\brejected key\b/i.test(prompt)) return '401: {"message":"Invalid API key"}';
  if (/\bexhausted backups\b/i.test(prompt)) {
    return modelFallbackFailure('429: {"message":"Too many requests"}', [
      {
        provider: "fake-provider",
        modelId: "fake-backup",
        status: "failed",
        reason: "429 quota exhausted",
      },
    ]);
  }
  if (/\bsigned out\b/i.test(prompt)) return MODEL_SIGN_IN_EXPIRED_ERROR;
  return /\boverloaded\b/i.test(prompt)
    ? '529: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
    : "Scripted run failure";
}
