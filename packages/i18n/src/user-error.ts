import { ph, t } from "@lingui/core/macro";
import {
  COMPUTER_RUNNING_ERROR,
  CONNECTOR_AUTH_UNAVAILABLE,
  isVoiceAccountErrorCode,
  MCP_OAUTH_CLIENT_REQUIRED,
  MCP_OAUTH_RESOURCE_REFUSED,
} from "@rakazo/contracts";
import type { CredentialField } from "@rakazo/core";
import {
  authErrorMessage,
  CALL_NOT_RINGING_ERROR,
  errorCode,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  MODEL_IMAGE_INPUT_ERROR,
  MODEL_IMAGE_INPUT_UNKNOWN,
  userErrorMessage,
} from "@rakazo/core";

/** Text for a failure: human messages pass through; network and implementation detail become copy. */
export function errorText(error: unknown, fallback = t`Something went wrong. Try again.`): string {
  const message =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? error.message
        : undefined;
  if (typeof message === "string" && message.trim() === MODEL_IMAGE_INPUT_ERROR)
    return t`This model cannot read images. Choose a model that supports images.`;
  if (typeof message === "string" && message.trim() === MODEL_IMAGE_INPUT_UNKNOWN)
    return t`Image input is not configured for this model.`;
  if (typeof message === "string" && message.trim() === CALL_NOT_RINGING_ERROR)
    return t`This call is no longer ringing.`;
  if (errorCode(error) === CONNECTOR_AUTH_UNAVAILABLE)
    return t`This app needs its own sign-in setup to connect.`;
  if (errorCode(error) === MCP_OAUTH_CLIENT_REQUIRED) return t`Needs an OAuth client ID`;
  if (errorCode(error) === MCP_OAUTH_RESOURCE_REFUSED)
    return t`The sign-in service refused this server's address. With your own OAuth client, add ${ph({ parameter: "resource=" })} to Authorization parameters.`;
  if (errorCode(error) === COMPUTER_RUNNING_ERROR) return t`Stop the computer first.`;
  if (errorCode(error) === "INVALID_EMAIL") return credentialIssueText("email");
  return (
    voiceAccountErrorText(error) ??
    userErrorMessage(error, { fallback, offline: t`Could not reach the server` })
  );
}

/** Text for an error or `/api/voice` body whose code says the voice account needs attention. */
export function voiceAccountErrorText(error: unknown): string | undefined {
  const code = errorCode(error);
  if (!isVoiceAccountErrorCode(code)) return undefined;
  return code === "VOICE_OUT_OF_CREDIT"
    ? t`Your voice provider is out of credit.`
    : t`Your voice provider key was rejected.`;
}

export function credentialIssueText(field: CredentialField): string {
  return field === "email" ? t`Enter a valid email` : t`Enter a password`;
}

/** Text for a failed auth client result or response body (`{ code, message }`). */
export function authErrorText(body: unknown, fallback: string): string {
  const code = errorCode(body);
  if (code === "SSO_UNAVAILABLE") return t`SSO is temporarily unavailable. Try again.`;
  if (code === "account_not_linked")
    return t`This email already has an account. Sign in the way you did before, then link this sign-in method in settings.`;
  if (code === "email_does_not_match") return t`Use an account with the same email address`;
  if (code === "ACCOUNT_DEACTIVATED") return t`This account is deactivated`;
  if (code === "REGISTRATION_CLOSED") return t`Registration is closed`;
  if (code === "EMAIL_NOT_ALLOWED") return t`Email is not allowed to register`;
  if (code === "EMAIL_NOT_AVAILABLE") return t`Email is not available`;
  if (code === "INVALID_EMAIL") return credentialIssueText("email");
  if (code === "EMAIL_VERIFICATION_REQUIRED" || code === "unable_to_link_account")
    return t`Email verification required`;
  if (code === "REAUTHENTICATION_REQUIRED") return t`Sign in again`;
  if (code === "PASSWORD_AUTH_DISABLED") return t`Password sign-in is turned off on this server`;
  if (code === "PASSWORD_COMPROMISED")
    return t`This password appeared in a data breach. Choose another.`;
  if (code === "PASSWORD_TOO_SHORT") {
    const min =
      body &&
      typeof body === "object" &&
      "minLength" in body &&
      typeof body.minLength === "number" &&
      Number.isInteger(body.minLength) &&
      body.minLength > 0
        ? body.minLength
        : MIN_PASSWORD_LENGTH;
    return t`Password must be at least ${ph({ min })} characters`;
  }
  if (code === "PASSWORD_TOO_LONG")
    return t`Password must be ${ph({ max: MAX_PASSWORD_LENGTH })} characters or fewer`;
  if (code === "EMAIL_DELETION_UNAVAILABLE") return t`Could not continue`;
  if (code === "INVALID_OTP") return t`Invalid code`;
  if (code === "OTP_EXPIRED" || code === "TOO_MANY_ATTEMPTS") return t`Request a new code`;
  return authErrorMessage(body, {
    fallback,
    email: credentialIssueText("email"),
    password: credentialIssueText("password"),
  });
}
