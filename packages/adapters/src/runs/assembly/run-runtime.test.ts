import { describe, expect, it } from "vitest";
import { runRuntimeEnvFromProcess } from "./run-runtime.js";

describe("runRuntimeEnvFromProcess", () => {
  it("parses shared API and worker runtime settings with strict defaults and trimming", () => {
    expect(runRuntimeEnvFromProcess({ NODE_ENV: "test" })).toMatchObject({
      dataDir: "./data",
      composioApiKey: undefined,
      cursorApiKey: undefined,
      teamChatJudgeProvider: undefined,
      teamChatJudgeModel: undefined,
      mcpStdioEnabled: false,
      mcpStdioAllowedCommands: [],
      mcpAllowPrivateEndpoint: false,
      mcpOAuthDefaultClients: {},
      pipedreamClientId: undefined,
      pipedreamClientSecret: undefined,
      pipedreamProjectId: undefined,
      pipedreamEnvironment: "development",
      userDevicesEnabled: true,
      browserSyncEnabled: false,
      inboundEmailDomain: undefined,
      integrationsCatalogUrl: undefined,
      sandboxSupervisorUrl: "http://127.0.0.1:7091",
      agentRuntime: "pi",
      wakeupDriver: "graphile",
      expoAccessToken: undefined,
      pushPreviewsEnabled: true,
      botEmailSmtpUrl: undefined,
      experiments: undefined,
      messagingOpenSignup: false,
    });

    expect(
      runRuntimeEnvFromProcess({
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
        PIPEDREAM_CLIENT_SECRET: " secret ",
        PIPEDREAM_PROJECT_ID: " project ",
        PIPEDREAM_ENVIRONMENT: "production",
        USER_DEVICES_ENABLED: "false",
        BROWSER_SYNC_ENABLED: "true",
        PHONE_CALLS_ENABLED: "true",
        PHONE_CALL_RING_SECONDS: "30",
        MAX_UPLOAD_SIZE_MB: "20",
        MAX_ATTACHMENTS_PER_MESSAGE: "7",
        WORKSPACE_SAVE_MAX_GB: "20",
        INBOUND_EMAIL_DOMAIN: " Bots.Example.Test ",
        TEAM_CHAT_JUDGE_PROVIDER: " openrouter ",
        TEAM_CHAT_JUDGE_MODEL: " small-model ",
        INTEGRATIONS_CATALOG_URL: " https://catalog.example.test ",
        SANDBOX_SUPERVISOR_URL: "http://127.0.0.1:7999",
        AGENT_RUNTIME: "scripted",
        WAKEUP_DRIVER: "memory",
        EXPO_ACCESS_TOKEN: " expo-token ",
        PUSH_PREVIEWS_ENABLED: "false",
        BOT_EMAIL_SMTP_URL: " smtps://bot.example.test ",
        EXPERIMENTS: " exp-a ",
        MESSAGING_OPEN_SIGNUP: "true",
      }),
    ).toMatchObject({
      dataDir: "/var/rakazo",
      composioApiKey: "composio-key",
      cursorApiKey: "cursor-key",
      deploymentModelKey: "openrouter-key",
      deploymentModelConfigured: true,
      defaultProvider: "openrouter",
      teamChatJudgeProvider: "openrouter",
      teamChatJudgeModel: "small-model",
      mcpStdioEnabled: true,
      mcpStdioAllowedCommands: ["npx", "uvx"],
      mcpStdio: expect.objectContaining({ idleMs: 1000 }),
      mcpAllowPrivateEndpoint: true,
      pipedreamClientId: "client",
      pipedreamClientSecret: "secret",
      pipedreamProjectId: "project",
      pipedreamEnvironment: "production",
      userDevicesEnabled: false,
      browserSyncEnabled: true,
      phoneCallsEnabled: true,
      phoneCallRingSeconds: 30,
      maxUploadSizeBytes: 20 * 1024 * 1024,
      maxAttachmentsPerMessage: 7,
      inboundEmailDomain: "bots.example.test",
      integrationsCatalogUrl: "https://catalog.example.test",
      sandboxSupervisorUrl: "http://127.0.0.1:7999",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      expoAccessToken: "expo-token",
      pushPreviewsEnabled: false,
      botEmailSmtpUrl: "smtps://bot.example.test",
      experiments: "exp-a",
      messagingOpenSignup: true,
    });
  });

  it("normalizes blank values to undefined and non-production Pipedream environments to development", () => {
    expect(
      runRuntimeEnvFromProcess({
        NODE_ENV: "test",
        COMPOSIO_API_KEY: "  ",
        CURSOR_API_KEY: "  ",
        PIPEDREAM_CLIENT_ID: "  ",
        PIPEDREAM_ENVIRONMENT: "staging",
        INBOUND_EMAIL_DOMAIN: "  ",
        EXPO_ACCESS_TOKEN: "  ",
        EXPERIMENTS: "  ",
      }),
    ).toMatchObject({
      composioApiKey: undefined,
      cursorApiKey: undefined,
      pipedreamClientId: undefined,
      pipedreamEnvironment: "development",
      inboundEmailDomain: undefined,
      expoAccessToken: undefined,
      experiments: undefined,
    });
  });

  it("rejects an invalid INBOUND_EMAIL_DOMAIN in both processes", () => {
    for (const invalid of [
      "localhost",
      "https://bots.example.com",
      "bots..example.com",
      "a b.com",
    ]) {
      expect(() =>
        runRuntimeEnvFromProcess({ NODE_ENV: "test", INBOUND_EMAIL_DOMAIN: invalid }),
      ).toThrow("INBOUND_EMAIL_DOMAIN must be a domain name such as bots.example.com");
    }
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
    expect(env("40").workspaceSaveLimits.maxBytes).toBe(40 * 1024 ** 3);
    expect(env().workspaceSaveLimits.maxBytes).toBe(20 * 1024 ** 3);
    expect(() => env("0")).toThrow("WORKSPACE_SAVE_MAX_GB");
  });
});
