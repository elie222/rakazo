import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  MCP_DYNAMIC_REGISTRATION_UNSUPPORTED,
  mcpOAuthRequirementMessage,
} from "../mcp-server-health.js";

/** Our own text, so callers may show it as is. */
export class McpOAuthServerMismatchError extends ClientError {
  constructor() {
    super(
      "BAD_REQUEST",
      "MCP OAuth authorization server differs from the one this client was first used with; reconfigure the server's OAuth client",
    );
    this.name = "McpOAuthServerMismatchError";
  }
}

/** The authorization server cannot register a client, so the user must enter one. */
export class McpOAuthClientRequiredError extends ClientError {
  /** @param revision The server revision the attempt used. */
  constructor(
    readonly revision: number,
    readonly authorizationServer?: string,
  ) {
    super("BAD_REQUEST", MCP_DYNAMIC_REGISTRATION_UNSUPPORTED, MCP_OAUTH_CLIENT_REQUIRED);
    this.name = "McpOAuthClientRequiredError";
  }
}

/** The authorization server accepts no client authentication this client can perform. */
export class McpOAuthUnsupportedAuthError extends ClientError {
  constructor(methods: readonly string[]) {
    super("BAD_REQUEST", mcpOAuthRequirementMessage(methods));
    this.name = "McpOAuthUnsupportedAuthError";
  }
}

/** The server's authorization server could not be reached; trying again later may work. */
export class McpOAuthUnavailableError extends ClientError {
  constructor(message: string, options?: ErrorOptions) {
    super("SERVICE_UNAVAILABLE", message, "SERVICE_UNAVAILABLE", options);
    this.name = "McpOAuthUnavailableError";
  }
}

/** A sign-in that cannot start or finish as asked, or that the server's authorization server refused. */
export class McpOAuthRefusedError extends ClientError {
  constructor(message: string, options?: ErrorOptions, code = "BAD_REQUEST") {
    super("BAD_REQUEST", message, code, options);
    this.name = "McpOAuthRefusedError";
  }
}

/** Saving sign-in state failed on our side: a fault to report, whatever the server last answered. */
export class McpOAuthStoreError extends Error {
  constructor(cause: unknown) {
    super("Could not save MCP OAuth state", { cause });
    this.name = "McpOAuthStoreError";
  }
}

export class McpReauthorizationRequiredError extends Error {
  readonly code = "MCP_REAUTHORIZATION_REQUIRED";
  constructor(readonly serverId: string) {
    super("MCP authorization expired. Reconnect this server in MCP settings.");
    this.name = "McpReauthorizationRequiredError";
  }
}
