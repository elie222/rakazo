import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { ModelCheckError } from "@rakazo/adapters";
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError, sanitizeModelConnectionError } from "@rakazo/core";

export type ConnectionCredentials = { apiKey?: string; headers?: Record<string, string> };

/**
 * What a client is told when a connection attempt fails. Every credential the attempt could have
 * sent is hidden here, so a client that does not hide them itself never receives them.
 */
export function modelConnectionErrorMessage(
  error: unknown,
  fallback: string,
  ...attempted: ConnectionCredentials[]
): string {
  if (!(error instanceof Error)) return fallback;
  const headerValues = attempted.flatMap(({ headers }) => Object.values(headers ?? {}));
  // The sanitizer only masks short values as whole words, but a provider can echo one anywhere.
  if (headerValues.some((value) => value.trim().length < 8)) return fallback;
  return sanitizeModelConnectionError(error.message, [
    ...attempted.map(({ apiKey }) => apiKey),
    ...headerValues,
  ]);
}

export function modelConnectionRefusal(error: unknown, ...attempted: ConnectionCredentials[]) {
  const message = modelConnectionErrorMessage(error, "Invalid model connection", ...attempted);
  return error instanceof ModelCheckError
    ? new ModelCheckError(error.probeKind, message)
    : new ClientError("BAD_REQUEST", message);
}

/** What a probe found wrong with the server or its details is the member's to fix. */
export function probeRefusal(error: unknown, attempted: ConnectionCredentials): unknown {
  return error instanceof ConnectionSetupError
    ? new ClientError(
        "BAD_REQUEST",
        modelConnectionErrorMessage(error, "Could not list models", attempted),
      )
    : error;
}

/** A secret store outage is answered as one the member waits out; any other failure is unchanged. */
export function secretStoreOutage(error: unknown): unknown {
  return error instanceof SecretStoreUnavailableError
    ? new ClientError("SERVICE_UNAVAILABLE", "Service Unavailable", undefined, { cause: error })
    : error;
}

export class ModelConnectionNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Connection not found");
  }
}

export class UnknownConnectionModelError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Unknown model for that connection");
  }
}

export class ModelCredentialsChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "Model credentials changed; retry.");
  }
}

export class ModelPreferencesChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "Model preferences changed; retry.");
  }
}

export class ModelConnectionRefusedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

export class ModelSettingsUserMismatchError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Forbidden");
  }
}

export class ModelSignInPendingError extends ClientError {
  constructor() {
    super("CONFLICT", "Sign-in has not finished yet.");
  }
}

export class ModelSignInFailedError extends ClientError {
  constructor(message: string) {
    super("NOT_FOUND", message);
  }
}

export class ModelProviderNotConnectedError extends ClientError {
  constructor(provider: string) {
    super("NOT_FOUND", `No model credential is connected for ${provider}.`);
  }
}
