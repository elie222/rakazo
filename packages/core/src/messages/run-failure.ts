import { sliceWellFormed } from "../primitives/slice-well-formed.js";
import {
  isPausedModelEndpoint,
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_REQUIRED_CONTEXT_ERROR,
  modelFallbackFailure,
  normalizeRunError,
  parseModelFallbackFailure,
  providerRejection,
} from "../runs/run-error.js";

const RUN_FAILURE_ERROR_MAX = 300;

/** Reason a run failed, clamped for display, or null when there is no usable error to show. */
export function runFailureError(event: {
  type: string;
  payload?: Record<string, unknown>;
}): string | null {
  if (event.type !== "run.failed") return null;
  const error = event.payload?.error;
  if (typeof error !== "string" || !error.trim()) return null;
  const message = error.trim();
  // Clamp each model's diagnostic so a fallback summary stays parseable for display.
  const fallback = parseModelFallbackFailure(message);
  if (fallback) {
    return modelFallbackFailure(
      clampRunFailure(fallback.primaryError, true),
      fallback.backups.map((item) => ({ ...item, reason: clampRunFailure(item.reason) })),
    );
  }
  return clampRunFailure(message);
}

// A provider can fail with a stack or a whole response body; the run record keeps the full
// text while the UI shows a bounded first line.
function clampRunFailure(message: string, fallbackPrimary = false): string {
  if (message.length <= RUN_FAILURE_ERROR_MAX) return message;
  const { status, providerMessage, kind, refused, retryMayHelp } = normalizeRunError(message);
  if (isPausedModelEndpoint(status, providerMessage)) return "409: The model endpoint is paused.";
  if (kind === "context" && providerRejection(message).requestLimit === "output")
    return MODEL_CONTEXT_TOO_SMALL_ERROR;
  // Truncated JSON cannot be parsed again. Keep the status that drives model recovery.
  const keepStatus = status === 413 || (retryMayHelp && kind !== "output");
  const diagnostic =
    keepStatus && status !== undefined && !message.startsWith(`${status}:`)
      ? `${status}: ${message}`
      : message;
  const excerpt = boundedDiagnostic(diagnostic);
  // A retryable primary lets a backup refusal determine the recovery action. Keep its reason when
  // clipping drops the retry signal or hides the provider's message behind truncated JSON.
  const clipped = normalizeRunError(excerpt);
  if (
    fallbackPrimary &&
    retryMayHelp &&
    providerMessage &&
    (!clipped.retryMayHelp || clipped.providerMessage !== providerMessage)
  ) {
    const reason = status ? `${status}: ${providerMessage}` : providerMessage;
    return boundedDiagnostic(reason);
  }
  // Clipping JSON can hide the refusal code. Keep the provider's explanation within the same limit.
  if (refused && !clipped.refused) {
    const prefix = status ? `${status}: ` : "";
    const reason = `${prefix}The model refused to complete the request: ${providerMessage ?? message}`;
    return boundedDiagnostic(reason);
  }
  return kind === "context" && status !== 413 && clipped.kind !== "context"
    ? MODEL_REQUIRED_CONTEXT_ERROR
    : excerpt;
}

function boundedDiagnostic(reason: string): string {
  return reason.length <= RUN_FAILURE_ERROR_MAX
    ? reason
    : `${sliceWellFormed(reason, RUN_FAILURE_ERROR_MAX)}…`;
}
