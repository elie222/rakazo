import { isModelCredentialRejected } from "@rakazo/adapter-kit";
import { isTimeoutError } from "@rakazo/core";
import { ModelCreditConnectionUnavailableError } from "../../model-credits/routing.js";
import { HostedModelCreditsRequiredError } from "../../models/credits/model-credit-observer.js";
import {
  CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE,
  CLOUDFLARE_WORKERS_AI_PROVIDER_ID,
  cloudflareModelConfigMessage,
} from "../../models/endpoints/cloudflare-ai-gateway.js";
import {
  ModelConnectionGoneError,
  UnavailableModelForAuthError,
} from "../../models/model-selection.js";
import { isRetiredModelCredentialError } from "../../runtime/pi/models/pi-oauth.js";

export function isTerminalModelSetupError(error: unknown): boolean {
  return (
    error instanceof UnavailableModelForAuthError ||
    error instanceof ModelCreditConnectionUnavailableError ||
    error instanceof HostedModelCreditsRequiredError ||
    isRetiredModelCredentialError(error) ||
    (error instanceof Error &&
      (error.message === CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE ||
        error.message === cloudflareModelConfigMessage(CLOUDFLARE_WORKERS_AI_PROVIDER_ID)))
  );
}

/** Bounded failure reason for model setup/fallback logs, without leaking raw error text. */
export function modelSetupFailureReason(error: unknown): string {
  if (error instanceof HostedModelCreditsRequiredError) return "credits_required";
  if (error instanceof ModelCreditConnectionUnavailableError)
    return "credit_connection_unavailable";
  if (isRetiredModelCredentialError(error)) return "credential_retired";
  if (isModelCredentialRejected(error)) return "credential_rejected";
  if (error instanceof ModelConnectionGoneError) return "connection_gone";
  if (error instanceof UnavailableModelForAuthError) return "model_unavailable_for_auth";
  if (
    error instanceof Error &&
    (error.message === CLOUDFLARE_AI_GATEWAY_CONFIG_MESSAGE ||
      error.message === cloudflareModelConfigMessage(CLOUDFLARE_WORKERS_AI_PROVIDER_ID))
  )
    return "gateway_config_error";
  if (isTimeoutError(error)) return "timeout";
  return "setup_error";
}
