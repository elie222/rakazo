import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it } from "vitest";
import { loadEnv, parseExtraAuthOrigins, withEnvOverrides } from "./env.js";

const base = {
  DATABASE_URL: "postgres://rakazo:rakazo@127.0.0.1:5433/rakazo",
  NODE_ENV: "test",
};

describe("loadEnv", () => {
  it("allows first-account setup when signups are disabled with 0", () => {
    expect(
      loadEnv({ ...base, RAKAZO_FIRST_ACCOUNT_SETUP: "true", SIGNUPS_ENABLED: "0" })
        .firstAccountSetup,
    ).toBe(true);
  });

  it("reads a private desktop forwarding origin independently of the API bind address", () => {
    expect(loadEnv(base).userDeviceForwardOrigin).toBeUndefined();
    expect(
      loadEnv({
        ...base,
        API_HOST: "127.0.0.1",
        USER_DEVICE_FORWARD_ORIGIN: " http://100.64.0.10:3100/ ",
      }),
    ).toMatchObject({
      apiHost: "127.0.0.1",
      userDeviceForwardOrigin: "http://100.64.0.10:3100",
    });
  });

  it("rejects a desktop forwarding URL with credentials", () => {
    expect(() =>
      loadEnv({ ...base, USER_DEVICE_FORWARD_ORIGIN: "http://peer:secret@api.internal:3100" }),
    ).toThrow("USER_DEVICE_FORWARD_ORIGIN");
  });

  it("defaults the attachment count to ten and accepts configured bounds", () => {
    expect(loadEnv(base).maxAttachmentsPerMessage).toBe(10);
    expect(loadEnv({ ...base, MAX_ATTACHMENTS_PER_MESSAGE: " " }).maxAttachmentsPerMessage).toBe(
      10,
    );
    for (const count of [1, 4, 8, 100]) {
      expect(
        loadEnv({ ...base, MAX_ATTACHMENTS_PER_MESSAGE: ` ${count} ` }).maxAttachmentsPerMessage,
      ).toBe(count);
    }
  });
  it.each(["0", "1e2", "101"])("rejects invalid attachment count %s", (value) => {
    expect(() => loadEnv({ ...base, MAX_ATTACHMENTS_PER_MESSAGE: value })).toThrow(
      "MAX_ATTACHMENTS_PER_MESSAGE",
    );
  });

  it("defaults API key count and request rate and accepts configured positive integers", () => {
    expect(loadEnv(base)).toMatchObject({
      maxApiKeysPerAccount: 50,
      apiKeyRequestsPerMinute: 60,
    });
    expect(
      loadEnv({
        ...base,
        MAX_API_KEYS_PER_ACCOUNT: "   ",
        API_KEY_REQUESTS_PER_MINUTE: "",
      }),
    ).toMatchObject({
      maxApiKeysPerAccount: 50,
      apiKeyRequestsPerMinute: 60,
    });
    for (const value of [1, 10, 240, 2_147_483_647]) {
      expect(
        loadEnv({
          ...base,
          MAX_API_KEYS_PER_ACCOUNT: ` ${value} `,
          API_KEY_REQUESTS_PER_MINUTE: ` ${value} `,
        }),
      ).toMatchObject({
        maxApiKeysPerAccount: value,
        apiKeyRequestsPerMinute: value,
      });
    }
  });

  it.each(["0", "-5", "1.5", "1e2", "abc", "2147483648"])(
    "rejects invalid API key limits %s",
    (value) => {
      expect(() => loadEnv({ ...base, MAX_API_KEYS_PER_ACCOUNT: value })).toThrow(
        "MAX_API_KEYS_PER_ACCOUNT",
      );
      expect(() => loadEnv({ ...base, API_KEY_REQUESTS_PER_MINUTE: value })).toThrow(
        "API_KEY_REQUESTS_PER_MINUTE",
      );
    },
  );

  it("reads credit codes case-insensitively, with an optional account limit", () => {
    expect(
      loadEnv({ ...base, CREDIT_CODES: "gift-code:10, LAUNCH2027:2.50:100" }).creditCodes,
    ).toEqual(
      new Map([
        ["GIFT-CODE", { code: "GIFT-CODE", creditCents: 1000, maxClaims: null }],
        ["LAUNCH2027", { code: "LAUNCH2027", creditCents: 250, maxClaims: 100 }],
      ]),
    );
  });
  it.each(["SHORT:10", "GIFT-CODE:0", "GIFT-CODE:10:0", "GIFT-CODE:10,gift-code:5"])(
    "rejects credit codes %s",
    (value) => {
      expect(() => loadEnv({ ...base, CREDIT_CODES: value })).toThrow("CREDIT_CODES");
    },
  );

  it("accepts an inbound email domain with an internationalized ending", () => {
    const secret = "fake-inbound-email-secret-0000000000";
    const source = {
      ...base,
      INBOUND_EMAIL_DOMAIN: "Bots.Example.XN--P1AI",
      INBOUND_EMAIL_SECRET: secret,
    };
    expect(loadEnv(source).inboundEmail).toEqual({ domain: "bots.example.xn--p1ai", secret });
  });

  it("enables calls by default and honors explicit opt-out", () => {
    expect(loadEnv(base).phoneCallsEnabled).toBe(true);
    for (const value of ["false", "FALSE", "0", "off", "no"]) {
      expect(loadEnv({ ...base, PHONE_CALLS_ENABLED: value }).phoneCallsEnabled).toBe(false);
    }
    expect(loadEnv({ ...base, PHONE_CALLS_ENABLED: "true" }).phoneCallsEnabled).toBe(true);
  });
  it("parses the call ring window and falls back for invalid values", () => {
    expect(loadEnv(base).phoneCallRingSeconds).toBe(45);
    expect(loadEnv({ ...base, PHONE_CALL_RING_SECONDS: "90" }).phoneCallRingSeconds).toBe(90);
    for (const value of ["", "0", "-1", "invalid", "NaN", "Infinity"]) {
      expect(loadEnv({ ...base, PHONE_CALL_RING_SECONDS: value }).phoneCallRingSeconds).toBe(45);
    }
  });

  it("defaults uploads to 50 MiB and parses a configured limit", () => {
    expect(loadEnv(base).maxUploadSizeBytes).toBe(50 * 1024 * 1024);
    expect(loadEnv({ ...base, MAX_UPLOAD_SIZE_MB: "" }).maxUploadSizeBytes).toBe(50 * 1024 * 1024);
    expect(loadEnv({ ...base, MAX_UPLOAD_SIZE_MB: " 25 " }).maxUploadSizeBytes).toBe(
      25 * 1024 * 1024,
    );
  });

  it.each(["0", "1e3", "9007199254740991"])("rejects invalid upload limit %s", (value) => {
    expect(() => loadEnv({ ...base, MAX_UPLOAD_SIZE_MB: value })).toThrow("MAX_UPLOAD_SIZE_MB");
  });
  it("keeps the 20 GiB computer save limit unless configured", () => {
    expect(loadEnv(base).workspaceSaveLimits).toEqual({
      maxBytes: 20 * 1024 ** 3,
      maxFiles: 1_000_000,
    });
    expect(loadEnv({ ...base, WORKSPACE_SAVE_MAX_GB: "40" }).workspaceSaveLimits.maxBytes).toBe(
      40 * 1024 ** 3,
    );
  });

  it.each(["0", "-1", "abc", "1e3"])("rejects invalid computer save limit %s", (value) => {
    expect(() => loadEnv({ ...base, WORKSPACE_SAVE_MAX_GB: value })).toThrow(
      "WORKSPACE_SAVE_MAX_GB",
    );
  });

  it("loads operator menu links and refuses to start on a bad value", () => {
    expect(loadEnv(base).navLinks).toEqual([]);
    expect(
      loadEnv({
        ...base,
        RAKAZO_NAV_LINKS: '[{"id":"clients","label":"Clients","path":"/ext/clients/"}]',
      }).navLinks,
    ).toEqual([{ id: "clients", label: "Clients", path: "/ext/clients/", trusted: false }]);
    expect(() =>
      loadEnv({ ...base, RAKAZO_NAV_LINKS: '[{"id":"x","label":"X","path":"/api/me"}]' }),
    ).toThrow("RAKAZO_NAV_LINKS");
  });
  it("keeps Crisp chat off unless a valid website ID is set", () => {
    expect(loadEnv(base).crispWebsiteId).toBeNull();
    expect(
      loadEnv({ ...base, CRISP_WEBSITE_ID: "c2c27ea6-4fdb-4350-a9fc-4b5b052dc5ec" }).crispWebsiteId,
    ).toBe("c2c27ea6-4fdb-4350-a9fc-4b5b052dc5ec");
    expect(() => loadEnv({ ...base, CRISP_WEBSITE_ID: "nope" })).toThrow("CRISP_WEBSITE_ID");
  });
  it("defaults the product path to Pi, Docker, and Graphile Worker", () => {
    const env = loadEnv(base);
    expect(env.agentRuntime).toBe("pi");
    expect(env.sandboxProvider).toBe("docker");
    expect(env.wakeupDriver).toBe("graphile");
    expect(env.apiHost).toBe("127.0.0.1");
    expect(env.nodeEnv).toBe("test");
  });

  it("defaults Pi JSONL session recording to off", () => {
    expect(loadEnv(base).piSessionRecording).toBe(false);
    expect(loadEnv({ ...base, PI_SESSION_RECORDING: "false" }).piSessionRecording).toBe(false);
    expect(loadEnv({ ...base, PI_SESSION_RECORDING: "1" }).piSessionRecording).toBe(false);
    expect(loadEnv({ ...base, PI_SESSION_RECORDING: "true" }).piSessionRecording).toBe(true);
  });

  it("keeps explicit emulator settings for pnpm test", () => {
    const env = loadEnv({
      ...base,
      AGENT_RUNTIME: "scripted",
      SANDBOX_PROVIDER: "fake",
      WAKEUP_DRIVER: "memory",
    });
    expect(env.agentRuntime).toBe("scripted");
    expect(env.sandboxProvider).toBe("fake");
    expect(env.wakeupDriver).toBe("memory");
  });

  it("loads an optional integrations catalog mirror", () => {
    expect(loadEnv(base).integrationsCatalogUrl).toBeUndefined();
    expect(
      loadEnv({ ...base, INTEGRATIONS_CATALOG_URL: " https://catalog.example.test/feed " })
        .integrationsCatalogUrl,
    ).toBe("https://catalog.example.test/feed");
  });

  it("loads provider-specific Daytona configuration", () => {
    const env = loadEnv({
      ...base,
      SANDBOX_PROVIDER: "daytona",
      DAYTONA_API_KEY: "test-daytona-key",
      DAYTONA_API_URL: "https://daytona.test/api",
      DAYTONA_TARGET: "test-target",
    });
    expect(env).toMatchObject({
      sandboxProvider: "daytona",
      sandboxOptions: {
        daytonaApiKey: "test-daytona-key",
        daytonaApiUrl: "https://daytona.test/api",
        daytonaTarget: "test-target",
      },
    });
  });

  it("loads provider-specific Boat configuration", () => {
    const env = loadEnv({
      ...base,
      SANDBOX_PROVIDER: "boat",
      BOAT_API_KEY: "test-boat-key",
      BOAT_API_URL: "https://boat.test/api/v1",
    });
    expect(env).toMatchObject({
      sandboxProvider: "boat",
      sandboxOptions: { boatApiKey: "test-boat-key", boatApiUrl: "https://boat.test/api/v1" },
    });
  });

  it("starts without reading a malformed computer setting until a computer is built", () => {
    const env = loadEnv({ ...base, KUBERNETES_SANDBOX_POD_ANNOTATIONS: "{" });
    expect(env.databaseUrl).toBe(base.DATABASE_URL);
    expect(() => env.sandboxOptions).toThrow(/KUBERNETES_SANDBOX_POD_ANNOTATIONS/);
  });

  it("keeps environment computer options a partial override leaves out", () => {
    const env = loadEnv({
      ...base,
      SANDBOX_PROVIDER: "daytona",
      DAYTONA_API_KEY: "test-daytona-key",
      DAYTONA_TARGET: "env-target",
    });
    expect(
      withEnvOverrides(env, { sandboxOptions: { daytonaTarget: "override-target" } })
        .sandboxOptions,
    ).toMatchObject({ daytonaApiKey: "test-daytona-key", daytonaTarget: "override-target" });
  });

  it("throws when production omits secrets", () => {
    expect(() =>
      loadEnv({
        DATABASE_URL: base.DATABASE_URL,
        NODE_ENV: "production",
      }),
    ).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("throws when production uses placeholder secrets", () => {
    expect(() =>
      loadEnv({
        DATABASE_URL: base.DATABASE_URL,
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: "dev-secret-change-me-please-32chars",
        ENCRYPTION_KEY: "real-encryption-key-value",
        SANDBOX_SUPERVISOR_TOKEN: "real-supervisor-token-with-enough-length",
        SCREEN_PROXY_SECRET: "real-screen-proxy-secret-with-enough-length",
      }),
    ).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("loads real secrets in production", () => {
    const env = loadEnv({
      DATABASE_URL: base.DATABASE_URL,
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
      ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
      SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
      SANDBOX_PROVIDER: "e2b",
      API_HOST: "0.0.0.0",
    });
    expect(env.authSecret).toBe("prod-auth-secret-with-enough-length");
    expect(env.encryptionKey).toBe("prod-encryption-key-with-enough-length");
    expect(env.sandboxSupervisorToken).toBeUndefined();
    expect(env.screenProxySecret).toBe("prod-screen-proxy-secret-with-enough-length");
    expect(env.apiHost).toBe("0.0.0.0");
  });

  it("encrypts content on servers by default and fails startup on an invalid switch", () => {
    const production = {
      DATABASE_URL: base.DATABASE_URL,
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
      ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
      SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
      SANDBOX_PROVIDER: "e2b",
    };
    expect(loadEnv(production).contentEncryption).toBe(true);
    expect(loadEnv({ ...production, CONTENT_ENCRYPTION: "off" }).contentEncryption).toBe(false);
    expect(
      loadEnv({ DATABASE_URL: base.DATABASE_URL, NODE_ENV: "development" }).contentEncryption,
    ).toBe(false);
    expect(() => loadEnv({ ...production, CONTENT_ENCRYPTION: "maybe" })).toThrow(
      /CONTENT_ENCRYPTION must be "on" or "off"/,
    );
  });

  it("falls back to none in production when Docker has no supervisor token", () => {
    const env = loadEnv({
      DATABASE_URL: base.DATABASE_URL,
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
      ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
      SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
      SANDBOX_PROVIDER: "docker",
    });
    expect(env.sandboxProvider).toBe("none");
    expect(env.sandboxSupervisorToken).toBeUndefined();
  });

  it("requires a dedicated supervisor token when Docker stays selected", () => {
    expect(() =>
      loadEnv({
        DATABASE_URL: base.DATABASE_URL,
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
        ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
        SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
        SANDBOX_PROVIDER: "docker",
        SANDBOX_SUPERVISOR_TOKEN: "too-short",
      }),
    ).toThrow(/SANDBOX_SUPERVISOR_TOKEN/);
  });

  it("exposes a deployed git revision when GIT_SHA is set", () => {
    expect(loadEnv(base).gitSha).toBeUndefined();
    expect(loadEnv({ ...base, GIT_SHA: "  3c6e209  " }).gitSha).toBe("3c6e209");
    expect(loadEnv({ ...base, RAKAZO_GIT_SHA: "abc1234" }).gitSha).toBe("abc1234");
  });

  it("loads per-client minimum builds and refuses a malformed one", () => {
    expect(loadEnv(base).minimumClientBuilds).toEqual({});
    expect(
      loadEnv({ ...base, RAKAZO_MIN_CLIENT_BUILD: "web=20261022093015" }).minimumClientBuilds,
    ).toEqual({ web: "20261022093015" });
    expect(() => loadEnv({ ...base, RAKAZO_MIN_CLIENT_BUILD: "latest" })).toThrow(
      /RAKAZO_MIN_CLIENT_BUILD/,
    );
  });

  it("loads an optional Expo access token", () => {
    expect(loadEnv(base).expoAccessToken).toBeUndefined();
    expect(loadEnv({ ...base, EXPO_ACCESS_TOKEN: " fake-expo-token " }).expoAccessToken).toBe(
      "fake-expo-token",
    );
  });

  it("keeps push previews on unless they are turned off", () => {
    expect(loadEnv(base).pushPreviewsEnabled).toBe(true);
    expect(loadEnv({ ...base, PUSH_PREVIEWS_ENABLED: "false" }).pushPreviewsEnabled).toBe(false);
  });

  it("loads SMTP configuration and keeps the email emulator out of production", () => {
    expect(
      loadEnv({
        ...base,
        SMTP_URL: " smtps://user:secret@smtp.example.test:465 ",
        EMAIL_FROM: " Rakazo <no-reply@example.test> ",
        EMAIL_EMULATOR: "true",
      }),
    ).toMatchObject({
      smtpUrl: "smtps://user:secret@smtp.example.test:465",
      emailFrom: "Rakazo <no-reply@example.test>",
      emailEmulator: true,
    });
    expect(
      loadEnv({
        ...base,
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: "prod-auth-secret-with-enough-length",
        ENCRYPTION_KEY: "prod-encryption-key-with-enough-length",
        SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
        SANDBOX_PROVIDER: "none",
        EMAIL_EMULATOR: "true",
      }).emailEmulator,
    ).toBe(false);
    expect(loadEnv({ ...base, NODE_ENV: "development" }).nodeEnv).toBe("development");
  });

  it("loads generic email API connection settings", () => {
    expect(
      loadEnv({ ...base, EMAIL_PROVIDER: " resend ", EMAIL_API_KEY: " fake-key " }),
    ).toMatchObject({
      emailProvider: "resend",
      emailApiKey: "fake-key",
    });
    expect(loadEnv(base).emailProvider).toBeUndefined();
    expect(loadEnv(base).emailApiKey).toBeUndefined();
  });

  it("defaults the remote MCP private-endpoint escape to off", () => {
    expect(loadEnv(base).mcpAllowPrivateEndpoint).toBe(false);
    expect(loadEnv({ ...base, MCP_ALLOW_PRIVATE_ENDPOINT: "true" }).mcpAllowPrivateEndpoint).toBe(
      true,
    );
    expect(loadEnv({ ...base, MCP_ALLOW_PRIVATE_ENDPOINT: "1" }).mcpAllowPrivateEndpoint).toBe(
      false,
    );
  });
});

describe("MCP_OAUTH_DEFAULT_CLIENTS", () => {
  const client = {
    client_id: "fake-client",
    client_secret: "fake-secret",
    scope: "read",
    servers: ["https://mcp.example.test"],
  };

  it("is off unless set", () => {
    expect(loadEnv(base).mcpOAuthDefaultClients).toEqual({});
    expect(loadEnv({ ...base, MCP_OAUTH_DEFAULT_CLIENTS: " " }).mcpOAuthDefaultClients).toEqual({});
  });

  it("reads a client per issuer, normalizing the issuer", () => {
    const env = loadEnv({
      ...base,
      MCP_OAUTH_DEFAULT_CLIENTS: JSON.stringify({ "https://issuer.example": client }),
    });

    expect(env.mcpOAuthDefaultClients).toEqual({ "https://issuer.example/": client });
  });

  it.each([
    ["malformed JSON", "{oops"],
    ["an http issuer", JSON.stringify({ "http://issuer.example/": client })],
    [
      "a client with no servers",
      JSON.stringify({ "https://issuer.example/": { client_id: "fake-client" } }),
    ],
    [
      "a missing client_id",
      JSON.stringify({ "https://issuer.example/": { servers: client.servers } }),
    ],
  ])("refuses %s at startup", (_name, value) => {
    expect(() => loadEnv({ ...base, MCP_OAUTH_DEFAULT_CLIENTS: value })).toThrow(
      /^MCP_OAUTH_DEFAULT_CLIENTS /,
    );
  });
});

describe("OIDC environment", () => {
  const oidc = {
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_CLIENT_ID: "fake-client",
    OIDC_CLIENT_SECRET: "fake-secret",
  };
  it("requires all credentials and an HTTPS issuer", () => {
    for (const [key, value] of Object.entries(oidc))
      expect(() => loadEnv({ ...base, [key]: value })).toThrow(/configured together/);
    expect(() =>
      loadEnv({ ...base, ...oidc, OIDC_ISSUER: "http://identity.example.test" }),
    ).toThrow(/HTTPS/);
  });
  it.each(["identity.example.test", "/issuer", "https://"])(
    "reports invalid issuer %s as a configuration error",
    (issuer) => {
      expect(() => loadEnv({ ...base, ...oidc, OIDC_ISSUER: issuer })).toThrow(
        "OIDC_ISSUER must be an HTTPS issuer URL",
      );
    },
  );
  it("reads fixed authorization parameters", () => {
    expect(
      loadEnv({
        ...base,
        ...oidc,
        OIDC_AUTHORIZATION_PARAMS: "domain_hint=example.test&constructor=x",
      }).oidc?.authorizationParams,
    ).toEqual({ domain_hint: "example.test", constructor: "x" });
  });
  it.each(["state=fixed", "Redirect_URI=https://attacker.example.test", "=value"])(
    "refuses authorization parameter %s, which the sign-in flow owns",
    (value) => {
      expect(() => loadEnv({ ...base, ...oidc, OIDC_AUTHORIZATION_PARAMS: value })).toThrow(
        /OIDC_AUTHORIZATION_PARAMS cannot set/,
      );
    },
  );
  it("refuses an authorization parameter set twice", () => {
    expect(() =>
      loadEnv({ ...base, ...oidc, OIDC_AUTHORIZATION_PARAMS: "prompt=select_account&prompt=none" }),
    ).toThrow("OIDC_AUTHORIZATION_PARAMS sets prompt twice");
  });
  it("accepts an explicitly configured discovery host", () => {
    const discoveryUrl = "https://metadata.example.test/client/.well-known/openid-configuration";
    expect(loadEnv({ ...base, ...oidc, OIDC_DISCOVERY_URL: discoveryUrl }).oidc?.discoveryUrl).toBe(
      discoveryUrl,
    );
    expect(loadEnv({ ...base, ...oidc }).oidc?.discoveryUrl).toBeUndefined();
  });
  it.each(["http://identity.example.test/discovery", "identity.example.test/discovery"])(
    "reports invalid discovery %s as a configuration error",
    (discoveryUrl) => {
      expect(() => loadEnv({ ...base, ...oidc, OIDC_DISCOVERY_URL: discoveryUrl })).toThrow(
        "OIDC_DISCOVERY_URL must be an HTTPS URL",
      );
    },
  );
  it("refuses a discovery document without OIDC credentials", () => {
    expect(() =>
      loadEnv({
        ...base,
        OIDC_DISCOVERY_URL: "https://identity.example.test/.well-known/openid-configuration",
      }),
    ).toThrow("OIDC_DISCOVERY_URL requires OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET");
  });
  it("guards password-only lockout without contacting discovery", () => {
    expect(() => loadEnv({ ...base, AUTH_PASSWORD_ENABLED: "false" })).toThrow(/requires OIDC/);
    expect(loadEnv({ ...base, ...oidc, AUTH_PASSWORD_ENABLED: "false" }).passwordAuth).toBe(false);
  });
  it("leaves the breached password check off unless explicitly enabled", () => {
    expect(loadEnv(base).breachedPasswordCheck).toBe(false);
    expect(
      loadEnv({ ...base, AUTH_BREACHED_PASSWORD_CHECK_ENABLED: "true" }).breachedPasswordCheck,
    ).toBe(true);
    expect(() => loadEnv({ ...base, AUTH_BREACHED_PASSWORD_CHECK_ENABLED: "yes" })).toThrow(
      "AUTH_BREACHED_PASSWORD_CHECK_ENABLED must be true or false",
    );
  });
  it("refuses an Auto Review confidence floor it can't read at startup", () => {
    expect(() => loadEnv({ ...base, RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE: "90" })).toThrow(
      "RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE must be a number from 0 to 1",
    );
    expect(() => loadEnv({ ...base, RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE: "0.9" })).not.toThrow();
    expect(() => loadEnv({ ...base, RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE: "" })).not.toThrow();
  });
  it("refuses a SIGNUPS_ENABLED value it can't read", () => {
    for (const value of ["false", "FALSE", " true ", "0", "1", ""]) {
      expect(loadEnv({ ...base, SIGNUPS_ENABLED: value }).signupsEnabled).toBe(value);
    }
    for (const value of ["no", "off", "flase"]) {
      expect(() => loadEnv({ ...base, SIGNUPS_ENABLED: value })).toThrow(
        "SIGNUPS_ENABLED must be true or false",
      );
    }
  });
  it("refuses a RAKAZO_LIVE_MODEL_CATALOG value it can't read at startup", () => {
    for (const value of ["off", "false", "0", "no", "on", ""]) {
      expect(() => loadEnv({ ...base, RAKAZO_LIVE_MODEL_CATALOG: value })).not.toThrow();
    }
    expect(() => loadEnv({ ...base, RAKAZO_LIVE_MODEL_CATALOG: "disabled" })).toThrow(
      "RAKAZO_LIVE_MODEL_CATALOG must be on or off",
    );
  });
  it("reads USER_DEVICES_ENABLED strictly and refuses a value it can't read", () => {
    expect(loadEnv(base).userDevicesEnabled).toBe(true);
    for (const value of ["", "  ", "true", "TRUE", "1"]) {
      expect(loadEnv({ ...base, USER_DEVICES_ENABLED: value }).userDevicesEnabled).toBe(true);
    }
    for (const value of ["false", "FALSE", "False", " false ", "0"]) {
      expect(loadEnv({ ...base, USER_DEVICES_ENABLED: value }).userDevicesEnabled).toBe(false);
    }
    for (const value of ["no", "off", "flase"]) {
      expect(() => loadEnv({ ...base, USER_DEVICES_ENABLED: value })).toThrow(
        "USER_DEVICES_ENABLED must be true or false",
      );
    }
  });
  it("offers paid support unless SUPPORT_PROMPT_ENABLED is false", () => {
    expect(loadEnv(base).supportPromptEnabled).toBe(true);
    expect(loadEnv({ ...base, SUPPORT_PROMPT_ENABLED: "false" }).supportPromptEnabled).toBe(false);
    expect(() => loadEnv({ ...base, SUPPORT_PROMPT_ENABLED: "off" })).toThrow(
      "SUPPORT_PROMPT_ENABLED must be true or false",
    );
  });
  it("reads the public plugin registries unless they are turned off", () => {
    expect(loadEnv(base).pluginRegistriesEnabled).toBe(true);
    expect(loadEnv({ ...base, PLUGIN_REGISTRIES_ENABLED: "false" }).pluginRegistriesEnabled).toBe(
      false,
    );
  });
  it("refuses a RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC value it can't read", () => {
    for (const value of ["", "0", "false", "1", "TRUE"]) {
      expect(() => loadEnv({ ...base, RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC: value })).not.toThrow();
    }
    expect(() => loadEnv({ ...base, RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC: "no" })).toThrow(
      "RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC must be true or false",
    );
  });
  it("defaults to SSO with no policy bypass", () => {
    expect(loadEnv({ ...base, ...oidc }).oidc).toMatchObject({
      name: "SSO",
      allowSignupBypass: false,
      scopes: ["openid", "email", "profile"],
    });
    expect(
      loadEnv({ ...base, ...oidc, OIDC_ALLOW_SIGNUP_BYPASS: "true" }).oidc?.allowSignupBypass,
    ).toBe(true);
  });
});

describe("social sign-in environment", () => {
  const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({
      type: "pkcs8",
      format: "pem",
    })
    .toString();
  const apple = {
    APPLE_CLIENT_ID: "com.example.service",
    APPLE_TEAM_ID: "TEAMID1234",
    APPLE_KEY_ID: "KEYID12345",
    APPLE_PRIVATE_KEY: privateKey,
  };

  it("leaves sign-in unchanged when no provider is configured", () => {
    expect(loadEnv(base).social).toBeUndefined();
  });

  it("enables a provider only when its credentials are complete", () => {
    expect(() => loadEnv({ ...base, GOOGLE_CLIENT_ID: "client" })).toThrow(/configured together/);
    expect(() => loadEnv({ ...base, ...apple, APPLE_KEY_ID: undefined })).toThrow(
      /configured together/,
    );
    expect(
      loadEnv({ ...base, GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret" }).social,
    ).toEqual({
      providers: [{ id: "google", name: "Google", clientId: "client", clientSecret: "secret" }],
    });
    expect(loadEnv({ ...base, ...apple }).social).toMatchObject({
      providers: [
        expect.objectContaining({
          id: "apple",
          clientId: "com.example.service",
        }),
      ],
    });
  });

  it("allows Google alone without passwords and refuses to disable the last provider", () => {
    const google = {
      ...base,
      AUTH_PASSWORD_ENABLED: "false",
      GOOGLE_CLIENT_ID: "c",
      GOOGLE_CLIENT_SECRET: "s",
    };
    expect(loadEnv(google)).toMatchObject({
      passwordAuth: false,
      social: { providers: [{ id: "google" }] },
    });
    expect(() => loadEnv({ ...google, AUTH_SOCIAL_ENABLED: "false" })).toThrow(/requires OIDC/);
  });

  it("requires an explicit opt-in to add social providers to SSO-only servers", () => {
    const server = {
      ...base,
      ...apple,
      GOOGLE_CLIENT_ID: "c",
      GOOGLE_CLIENT_SECRET: "s",
      OIDC_ISSUER: "https://identity.example.test",
      OIDC_CLIENT_ID: "client",
      OIDC_CLIENT_SECRET: "secret",
      AUTH_PASSWORD_ENABLED: "false",
    };
    expect(loadEnv(server).social).toBeUndefined();
    expect(
      loadEnv({ ...server, AUTH_SOCIAL_ENABLED: "true" }).social?.providers.map((p) => p.id),
    ).toEqual(["google", "apple"]);
  });

  it("reads the Apple private key from a file", () => {
    const dir = mkdtempSync(join(tmpdir(), "rakazo-apple-"));
    const file = join(dir, "key.p8");
    try {
      writeFileSync(file, privateKey);
      expect(
        loadEnv({ ...base, ...apple, APPLE_PRIVATE_KEY: undefined, APPLE_PRIVATE_KEY_FILE: file })
          .social?.providers[0],
      ).toMatchObject({ id: "apple" });
      expect(() => loadEnv({ ...base, ...apple, APPLE_PRIVATE_KEY_FILE: file })).toThrow(
        /not both/,
      );
      try {
        loadEnv({
          ...base,
          ...apple,
          APPLE_PRIVATE_KEY: undefined,
          APPLE_PRIVATE_KEY_FILE: join(dir, "missing.p8"),
        });
        expect.unreachable("Missing private key must fail startup");
      } catch (error) {
        expect(error).toMatchObject({
          message: "APPLE_PRIVATE_KEY_FILE could not be read",
          cause: { code: "ENOENT", path: join(dir, "missing.p8") },
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("web origin", () => {
  it("drops trailing slashes so links never double up", () => {
    expect(loadEnv({ ...base, WEB_ORIGIN: "https://app.example.com/" }).webOrigin).toBe(
      "https://app.example.com",
    );
    expect(loadEnv({ ...base, WEB_ORIGIN: "https://app.example.com///" }).webOrigin).toBe(
      "https://app.example.com",
    );
    expect(loadEnv({ ...base, WEB_ORIGIN: " https://app.example.com " }).webOrigin).toBe(
      "https://app.example.com",
    );
  });

  it("keeps the local default when none is set", () => {
    expect(loadEnv(base).webOrigin).toBe("http://127.0.0.1:5173");
    expect(loadEnv(base).authUrl).toBe("http://127.0.0.1:5173");
  });

  it.each(["", " \t "])("uses the local default for blank WEB_ORIGIN %j", (value) => {
    const env = loadEnv({ ...base, WEB_ORIGIN: value });
    expect(env.webOrigin).toBe("http://127.0.0.1:5173");
    expect(env.authUrl).toBe("http://127.0.0.1:5173");
  });

  it.each(["", " \t "])("uses webOrigin for blank BETTER_AUTH_URL %j", (value) => {
    const env = loadEnv({
      ...base,
      WEB_ORIGIN: "https://app.example.com/",
      BETTER_AUTH_URL: value,
    });
    expect(env.authUrl).toBe("https://app.example.com");
  });

  it("normalises BETTER_AUTH_URL the same way and keeps a path", () => {
    const env = loadEnv({
      ...base,
      WEB_ORIGIN: "https://app.example.com/",
      BETTER_AUTH_URL: "https://auth.example.com/base/",
    });
    expect(env.authUrl).toBe("https://auth.example.com/base");
    expect(env.webOrigin).toBe("https://app.example.com");
  });

  it("refuses something that is not an absolute URL", () => {
    expect(() => loadEnv({ ...base, WEB_ORIGIN: "app.example.com" })).toThrow(
      "WEB_ORIGIN must be an absolute http(s) URL",
    );
  });

  it("names BETTER_AUTH_URL when it is invalid", () => {
    expect(() => loadEnv({ ...base, BETTER_AUTH_URL: "app.example.com" })).toThrow(
      "BETTER_AUTH_URL must be an absolute http(s) URL",
    );
  });

  it.each(["WEB_ORIGIN", "BETTER_AUTH_URL"])("refuses non-HTTP URLs for %s", (name) => {
    expect(() => loadEnv({ ...base, [name]: "app.example.com:5173" })).toThrow(
      `${name} must be an absolute http(s) URL`,
    );
  });

  it.each(["WEB_ORIGIN", "BETTER_AUTH_URL"])("does not expose invalid %s values", (name) => {
    const value = "postgres://user:password@db.example.test/database";
    const load = () => loadEnv({ ...base, [name]: value });
    expect(load).toThrow(`${name} must be an absolute http(s) URL`);
    expect(load).not.toThrow(value);
  });
});

describe("directory provisioning environment", () => {
  it("requires a single explicit enrollment target and a configured identity source", () => {
    const config = { ...base, SCIM_BEARER_TOKEN: "a".repeat(32) };
    expect(loadEnv(config).enrollmentOrganizationId).toBeUndefined();
    expect(
      loadEnv({ ...config, AUTH_ENROLLMENT_ORGANIZATION_ID: " org-1 " }).enrollmentOrganizationId,
    ).toBe("org-1");
    expect(() => loadEnv({ ...base, AUTH_ENROLLMENT_ORGANIZATION_ID: "org-1" })).toThrow(
      "AUTH_ENROLLMENT_ORGANIZATION_ID",
    );
    expect(() => loadEnv({ ...config, AUTH_ENROLLMENT_ORGANIZATION_ID: "one,two" })).toThrow(
      "AUTH_ENROLLMENT_ORGANIZATION_ID",
    );
  });
  it("stays off without a token and keeps a long one", () => {
    expect(loadEnv(base).scimBearerToken).toBeUndefined();
    expect(loadEnv({ ...base, SCIM_BEARER_TOKEN: " " }).scimBearerToken).toBeUndefined();
    const token = "a".repeat(32);
    expect(loadEnv({ ...base, SCIM_BEARER_TOKEN: ` ${token} ` }).scimBearerToken).toBe(token);
  });
  it.each(["a".repeat(31), `${"a".repeat(16)} ${"a".repeat(16)}`])(
    "refuses a short or spaced token",
    (token) => {
      expect(() => loadEnv({ ...base, SCIM_BEARER_TOKEN: token })).toThrow("SCIM_BEARER_TOKEN");
    },
  );
});

describe("RAKAZO_EXTRA_AUTH_ORIGINS", () => {
  it("is empty when unset or blank", () => {
    expect(loadEnv(base).extraAuthOrigins).toEqual([]);
    expect(parseExtraAuthOrigins(" , ")).toEqual([]);
  });

  it("keeps https origins and http on loopback or a private network, normalized", () => {
    expect(
      parseExtraAuthOrigins(
        "https://host.tailnet.ts.net/, http://192.168.1.20:5173 ,http://100.64.1.2,http://localhost:5173,https://host.tailnet.ts.net",
      ),
    ).toEqual([
      "https://host.tailnet.ts.net",
      "http://192.168.1.20:5173",
      "http://100.64.1.2",
      "http://localhost:5173",
    ]);
  });

  it("drops invalid entries", () => {
    expect(
      parseExtraAuthOrigins(
        "http://example.com,ftp://host,rakazo://,not a url,https://host/path,https://u:p@host,*",
      ),
    ).toEqual([]);
  });
});

describe("SANDBOX_COMMAND_TIMEOUT_MS", () => {
  afterEach(() => {
    installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
  });

  it("warns at startup when the value is above the maximum", () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    loadEnv({ ...base, SANDBOX_COMMAND_TIMEOUT_MS: "7200000" });
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({ level: "warn", maximumMs: 3_600_000 });
  });

  it.each([undefined, "300000", "3600000", "0", "invalid"])("stays quiet for %s", (value) => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    loadEnv({ ...base, SANDBOX_COMMAND_TIMEOUT_MS: value });
    expect(sink.events).toEqual([]);
  });
});
