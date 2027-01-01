import { ClientError } from "@rakazo/core";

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
