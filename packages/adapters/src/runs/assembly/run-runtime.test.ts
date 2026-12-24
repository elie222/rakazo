import { phoneCallSettings, uploadSizeFromEnv } from "@rakazo/core";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";
import { describe, expect, it } from "vitest";
import { mcpStdioOptionsFromEnv } from "../../mcp/mcp-connector.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import { webOriginFromEnv } from "../../server/server-foundation.js";
import { workspaceSaveLimits } from "../../storage/workspace-save-policy.js";
import { deploymentLabsFromEnv } from "../labs-env.js";
import { runRuntimeEnvFromProcess } from "./run-runtime.js";

// What the worker read inline before it shared the runtime builder with the API.
function previousWorkerValues(source: NodeJS.ProcessEnv) {
  const { key, configured, provider, model } = resolveDeploymentModel(source);
  return {
    dataDir: source.DATA_DIR ?? "./data",
    encryptionKey: resolveEncryptionKey(source),
    composioApiKey: source.COMPOSIO_API_KEY,
    composioVerbatimResults: source.COMPOSIO_VERBATIM_RESULTS === "true",
    cursorApiKey: source.CURSOR_API_KEY,
    deploymentModelKey: key,
    deploymentModelConfigured: configured,
    // The API's ambient team-chat judge settings, which the worker's jobs now use too.
    defaultProvider: provider,
    defaultModel: model,
    teamChatJudgeProvider: source.TEAM_CHAT_JUDGE_PROVIDER?.trim() || undefined,
    teamChatJudgeModel: source.TEAM_CHAT_JUDGE_MODEL?.trim() || undefined,
    mcpStdioEnabled: source.MCP_STDIO_ENABLED === "true",
    mcpStdioAllowedCommands: (source.MCP_STDIO_ALLOWED_COMMANDS ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    mcpStdio: mcpStdioOptionsFromEnv(source),
    mcpAllowPrivateEndpoint: source.MCP_ALLOW_PRIVATE_ENDPOINT === "true",
    mcpOAuthDefaultClients: {},
    pipedreamClientId: source.PIPEDREAM_CLIENT_ID,
    pipedreamClientSecret: source.PIPEDREAM_CLIENT_SECRET,
    pipedreamProjectId: source.PIPEDREAM_PROJECT_ID,
    pipedreamEnvironment: source.PIPEDREAM_ENVIRONMENT,
    digitaloceanActionGatewayToken: source.DIGITALOCEAN_ACTION_GATEWAY_TOKEN?.trim() || undefined,
    deploymentLabs: deploymentLabsFromEnv(source),
    ...phoneCallSettings(source),
    maxUploadSizeBytes: uploadSizeFromEnv(source),
    workspaceSaveLimits: workspaceSaveLimits(source),
    inboundEmailDomain: source.INBOUND_EMAIL_DOMAIN?.trim().toLowerCase() || undefined,
    webOrigin: webOriginFromEnv(source),
  };
}

describe("runRuntimeEnvFromProcess", () => {
  it.each<NodeJS.ProcessEnv>([
    { NODE_ENV: "test" },
    {
      NODE_ENV: "test",
      DATA_DIR: "/var/rakazo",
      ENCRYPTION_KEY: "offline-encryption-key-at-least-32-chars",
      COMPOSIO_API_KEY: " composio-key ",
      CURSOR_API_KEY: " cursor-key ",
      PI_DEFAULT_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "openrouter-key",
      MCP_STDIO_ENABLED: "true",
      MCP_STDIO_ALLOWED_COMMANDS: " npx, uvx ,,",
      MCP_STDIO_IDLE_MS: "1000",
      MCP_ALLOW_PRIVATE_ENDPOINT: "true",
      PIPEDREAM_CLIENT_ID: " client ",
      PIPEDREAM_CLIENT_SECRET: "secret",
      PIPEDREAM_PROJECT_ID: "project",
      PIPEDREAM_ENVIRONMENT: "production",
      TICKET_BOARD_ENABLED: "true",
      PHONE_CALLS_ENABLED: "true",
      PHONE_CALL_RING_SECONDS: "30",
      MAX_UPLOAD_SIZE_MB: "20",
      WORKSPACE_SAVE_MAX_GB: "20",
      INBOUND_EMAIL_DOMAIN: " Bots.Example.Test ",
      TEAM_CHAT_JUDGE_PROVIDER: " openrouter ",
      TEAM_CHAT_JUDGE_MODEL: "small-model",
    },
    { NODE_ENV: "test", INBOUND_EMAIL_DOMAIN: "  ", PIPEDREAM_ENVIRONMENT: "staging" },
  ])("reads the values the worker read before (%#)", (source) => {
    const {
      maxAttachmentsPerMessage: _,
      browserSyncEnabled: __,
      ...env
    } = runRuntimeEnvFromProcess(source);
    expect(env).toEqual(previousWorkerValues(source));
  });

  it("reads BROWSER_SYNC_ENABLED with default false", () => {
    expect(runRuntimeEnvFromProcess({ NODE_ENV: "test" }).browserSyncEnabled).toBe(false);
    expect(
      runRuntimeEnvFromProcess({ NODE_ENV: "test", BROWSER_SYNC_ENABLED: "true" })
        .browserSyncEnabled,
    ).toBe(true);
  });

  it("reads the configured attachment count for the worker", () => {
    expect(
      runRuntimeEnvFromProcess({ NODE_ENV: "test", MAX_ATTACHMENTS_PER_MESSAGE: "7" })
        .maxAttachmentsPerMessage,
    ).toBe(7);
  });

  it("reads the default MCP OAuth clients and rejects a malformed value", () => {
    const env = (MCP_OAUTH_DEFAULT_CLIENTS?: string) =>
      runRuntimeEnvFromProcess({ NODE_ENV: "test", MCP_OAUTH_DEFAULT_CLIENTS });
    expect(
      env(
        '{"https://issuer.example":{"client_id":"fake-client","servers":["https://mcp.example.test"]}}',
      ).mcpOAuthDefaultClients,
    ).toEqual({
      "https://issuer.example/": {
        client_id: "fake-client",
        servers: ["https://mcp.example.test"],
      },
    });
    expect(() => env("{oops")).toThrow("MCP_OAUTH_DEFAULT_CLIENTS");
  });

  it("reads the computer save limit and rejects a bad one", () => {
    const env = (WORKSPACE_SAVE_MAX_GB?: string) =>
      runRuntimeEnvFromProcess({ NODE_ENV: "test", WORKSPACE_SAVE_MAX_GB });
    expect(env("20").workspaceSaveLimits.maxBytes).toBe(20 * 1024 ** 3);
    expect(env().workspaceSaveLimits.maxBytes).toBe(5 * 1024 ** 3);
    expect(() => env("0")).toThrow("WORKSPACE_SAVE_MAX_GB");
  });
});
