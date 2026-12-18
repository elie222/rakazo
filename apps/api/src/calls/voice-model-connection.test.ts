import { VoiceAccountError } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import * as db from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openInAppRealtime } from "./app-live-voice.js";
import type { VoiceDeps } from "./voice.js";
import {
  effectiveVoiceStatus,
  loadDefaultVoiceCredential,
  mountVoiceHttpRoutes,
  persistVoiceCredential,
  synthesizeVoice,
  transcribeInboundVoice,
  transcribeVoice,
  withVoiceConnection,
} from "./voice.js";
import { accountVoiceCatalog, voiceCredentialDetails } from "./voice-model-connection.js";

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

const xaiModelCredential = {
  id: "model-cred-1",
  userId: actor.userId,
  provider: "xai",
  label: "xAI",
  secretId: "model-secret",
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

/** The account's model connections and stored secrets, keyed by secret id. */
function modelConnectionDeps(
  plaintexts: Record<string, string>,
  prisma: Record<string, unknown> = {},
  modelCredentials = [xaiModelCredential],
) {
  type Where = { id?: string; provider?: string | { in: string[] } };
  const matches = (row: typeof xaiModelCredential, where: Where = {}) =>
    (!where.id || row.id === where.id) &&
    (!where.provider ||
      (typeof where.provider === "string"
        ? row.provider === where.provider
        : where.provider.in.includes(row.provider)));
  return {
    prisma: {
      userModelPreference: { findMany: vi.fn().mockResolvedValue([]) },
      userModelCredential: {
        findMany: vi.fn(async ({ where }: { where?: Where } = {}) =>
          modelCredentials.filter((row) => matches(row, where)),
        ),
        findFirst: vi.fn(async ({ where }: { where?: Where } = {}) => {
          const row = modelCredentials.find((credential) => matches(credential, where));
          return row ? { ...row, userPreferences: [] } : null;
        }),
      },
      secret: {
        findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
          where.id.in
            .filter((id) => id in plaintexts)
            .map((id) => ({ id, ciphertext: `cipher:${id}` })),
        ),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id in plaintexts ? { id: where.id, ciphertext: `cipher:${where.id}` } : null,
        ),
      },
      ...prisma,
    },
    secrets: {
      load: vi.fn((ciphertext: string) => plaintexts[ciphertext.replace(/^cipher:/, "")]),
      put: vi.fn().mockResolvedValue({ id: "voice-secret", ciphertext: "cipher:voice-secret" }),
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("synthesizeVoice through a model connection", () => {
  const linkedPreference = {
    isDefault: true,
    voiceId: "eve",
    speechModel: null,
    credential: {
      id: "cred-1",
      userId: actor.userId,
      provider: "xai",
      secretId: "voice-secret",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  };
  const voicePrisma = {
    aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
    spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
    userVoicePreference: { findFirst: vi.fn().mockResolvedValue(linkedPreference) },
  };

  it("speaks with the model connection's key", async () => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const deps = modelConnectionDeps(
      {
        "voice-secret": adapters.modelConnectionVoiceSecret(),
        "model-secret": "xai-model-key",
      },
      voicePrisma,
    ) as unknown as VoiceDeps;

    await synthesizeVoice(deps, actor, { text: "Hello" });

    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({
      apiKey: "xai-model-key",
      voiceId: "eve",
    });
  });

  it("speaks with the model connection it was linked to, not the newest one", async () => {
    const synthesize = vi
      .fn()
      .mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const newest = { ...xaiModelCredential, id: "model-cred-new", secretId: "model-secret-new" };
    const linked = { ...xaiModelCredential, id: "model-cred-old", secretId: "model-secret-old" };
    const deps = modelConnectionDeps(
      {
        "voice-secret": adapters.modelConnectionVoiceSecret("model-cred-old"),
        "model-secret-new": "xai-newest-key",
        "model-secret-old": "xai-linked-key",
      },
      voicePrisma,
      [newest, linked],
    ) as unknown as VoiceDeps;

    await synthesizeVoice(deps, actor, { text: "Hello" });

    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({ apiKey: "xai-linked-key" });
  });

  it("asks to reconnect the model provider once that connection is gone", async () => {
    const synthesize = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ synthesize } as never);
    const deps = modelConnectionDeps(
      { "voice-secret": adapters.modelConnectionVoiceSecret() },
      voicePrisma,
      [],
    ) as unknown as VoiceDeps;
    const app = new Hono();
    const voiceOriginEnv = {
      webOrigin: "https://app.example.test",
      apiUrl: "https://api.example.test",
      authUrl: "https://app.example.test",
    };
    mountVoiceHttpRoutes(app, deps, async () => actor, voiceOriginEnv);

    const response = await app.request("/api/voice/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello" }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: "Connect xAI in Models settings.",
    });
    expect(synthesize).not.toHaveBeenCalled();
  });
});

describe("live calls on a ChatGPT sign-in", () => {
  const request = { instructions: "", tools: [], onEvent: () => undefined };

  function callDeps(modelCredentials: (typeof xaiModelCredential)[]) {
    const open = vi.fn().mockResolvedValue({ delegates: true });
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      openRealtimeSession: open,
    } as never);
    vi.spyOn(db, "runAsTenant").mockImplementation(async (_actor, run) => run());
    const signIn = adapters.serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: "chatgpt-access-token",
        refresh: "chatgpt-refresh-token",
        expires: Date.now() + 60 * 60_000,
      },
    });
    const deps = modelConnectionDeps(
      { "voice-secret": "sk-paid-openai-key", "model-secret": signIn },
      {
        aiDataConsent: { findFirst: vi.fn().mockResolvedValue({ recipientKey: "allowed" }) },
        spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
        userVoicePreference: {
          findFirst: vi.fn().mockResolvedValue({
            isDefault: true,
            voiceId: "cove",
            speechModel: null,
            realtimeModel: "gpt-live-chatgpt",
            credential: { id: "cred-1", provider: "openai", secretId: "voice-secret" },
          }),
        },
      },
      modelCredentials,
    ) as unknown as VoiceDeps;
    return { deps, open };
  }

  it("uses the sign-in, not the voice connection's key", async () => {
    const { deps, open } = callDeps([{ ...xaiModelCredential, provider: "openai-codex" }]);
    await openInAppRealtime(deps, actor, request);
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      apiKey: "chatgpt-access-token",
      model: "gpt-live-chatgpt",
    });
  });

  it("refuses renewal after the preferred subscription changes", async () => {
    const credentials = [{ ...xaiModelCredential, provider: "openai-codex" }];
    const { deps, open } = callDeps(credentials);
    const { account } = await openInAppRealtime(deps, actor, request);
    await openInAppRealtime(deps, actor, request, account);
    credentials[0] = { ...xaiModelCredential, provider: "openai-codex", id: "another-sign-in" };
    await expect(openInAppRealtime(deps, actor, request, account)).rejects.toThrow(
      "voice settings changed",
    );
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("tries neither the key nor a backup when the service is down", async () => {
    const { deps, open } = callDeps([{ ...xaiModelCredential, provider: "openai-codex" }]);
    const price = { unit: "seconds", microsPerUnit: 1, maxRequestMicros: 600 };
    const backup = { provider: "xai", connection: { plaintext: "backup-key" }, voiceId: "eve" };
    const liveFallbacks = [{ ...backup, pricing: { ...price, model: "backup-model" } }];
    Object.assign(deps, { env: { deploymentVoice: { provider: "google", liveFallbacks } } });
    const outage = new adapters.VoiceProviderUnavailableError();
    open.mockRejectedValueOnce(outage);
    await expect(openInAppRealtime(deps, actor, request)).rejects.toBe(outage);
    expect(open).toHaveBeenCalledOnce();
  });

  it("refuses the call without a sign-in instead of spending the key", async () => {
    const { deps, open } = callDeps([]);
    await expect(openInAppRealtime(deps, actor, request)).rejects.toThrow(
      "Connect OpenAI Codex in Models settings.",
    );
    expect(open).not.toHaveBeenCalled();
  });
});

describe("voiceCredentialDetails", () => {
  const linked = { provider: "xai", secretId: "voice-secret" };
  it("batches account secrets, preserves order and skips unrelated keys", async () => {
    const deps = modelConnectionDeps({
      "voice-secret": adapters.modelConnectionVoiceSecret("model-1"),
      unnamed: adapters.modelConnectionVoiceSecret(),
      keyed: "xai-test-key",
      broken: "broken",
      server: adapters.serializeOpenAiCompatibleVoiceSecret({
        baseUrl: "https://voice.example.test/v1",
        apiKey: "test-key",
      }),
    });
    deps.secrets.load.mockImplementationOnce(() => {
      throw new Error("bad ciphertext");
    });
    const rows = [
      { ...linked, secretId: "broken" },
      linked,
      { provider: "elevenlabs", secretId: "hosted" },
      { ...linked, secretId: "unnamed" },
      { ...linked, secretId: "keyed" },
      { ...linked, secretId: "missing" },
      { provider: "openai-compatible", secretId: "server" },
    ];
    expect(await voiceCredentialDetails(deps as unknown as VoiceDeps, actor, rows)).toEqual([
      { hasKey: true },
      { hasKey: false, modelCredentialId: "model-1" },
      { hasKey: true },
      { hasKey: false },
      { hasKey: true },
      { hasKey: true },
      {
        hasKey: true,
        server: expect.objectContaining({ endpoint: "https://voice.example.test/v1" }),
      },
    ]);
    expect(deps.prisma.secret.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        userId: actor.userId,
        spaceId: null,
        id: { in: ["broken", "voice-secret", "unnamed", "keyed", "missing", "server"] },
      },
      select: { id: true, ciphertext: true },
    });
    expect(deps.secrets.load).toHaveBeenCalledTimes(5);
  });

  it("keeps server settings optional but reports a failed link lookup", async () => {
    const deps = modelConnectionDeps({});
    const outage = new Error("database unavailable");
    deps.prisma.secret.findMany.mockRejectedValue(outage);
    const read = (provider: string) =>
      voiceCredentialDetails(deps as unknown as VoiceDeps, actor, [{ ...linked, provider }]);
    await expect(read("openai-compatible")).resolves.toEqual([{ hasKey: true }]);
    await expect(read(linked.provider)).rejects.toBe(outage);
  });
});

describe("accountVoiceCatalog", () => {
  async function catalogFor(
    modelCredentials: Array<typeof xaiModelCredential>,
    allowPersonalModels = true,
  ) {
    const deps = modelConnectionDeps(
      {},
      { space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels } }) } },
      modelCredentials,
    ) as unknown as VoiceDeps;
    return accountVoiceCatalog(deps, actor);
  }

  it("keeps voice providers available without offering blocked model sign-in", async () => {
    const xai = (await catalogFor([], false)).find((entry) => entry.id === "xai");
    expect(xai).toBeDefined();
    expect(xai).not.toHaveProperty("modelSignIn");
  });

  it("lists each of the account's model connections a provider can use for voice", async () => {
    const second = { ...xaiModelCredential, id: "model-cred-2", label: "xAI 2" };
    const catalog = await catalogFor([xaiModelCredential, second]);
    expect(catalog.find((entry) => entry.id === "xai")).toMatchObject({
      modelConnection: true,
      modelConnections: [
        { id: "model-cred-1", label: "xAI" },
        { id: "model-cred-2", label: "xAI 2" },
      ],
    });
    expect(catalog.find((entry) => entry.id === "xai")).not.toHaveProperty("modelSignIn");
    expect(catalog.filter((entry) => entry.modelConnections)).toHaveLength(1);
  });

  it("names each connection as Models does", async () => {
    const catalog = await catalogFor([
      { ...xaiModelCredential, id: "unnamed", label: "xai" },
      { ...xaiModelCredential, id: "blank", label: " " },
      { ...xaiModelCredential, id: "email", label: "me@example.test" },
    ]);
    expect(catalog.find((entry) => entry.id === "xai")?.modelConnections).toEqual([
      { id: "unnamed", label: "xAI" },
      { id: "blank", label: "xAI" },
      { id: "email", label: "xAI (me@example.test)" },
    ]);
  });

  it("offers the Models sign-in when the account has no connection voice can use", async () => {
    for (const credentials of [[], [{ ...xaiModelCredential, provider: "openai" }]]) {
      const xai = (await catalogFor(credentials)).find((entry) => entry.id === "xai");
      expect(xai).not.toHaveProperty("modelConnections");
      expect(xai).not.toHaveProperty("modelConnection");
      expect(xai?.modelSignIn).toBe(
        adapters.listPiCatalog().find((model) => model.provider === "xai" && model.signIn)
          ?.oauthLabel,
      );
      expect(xai?.modelSignIn).toBeTruthy();
    }
    const others = (await catalogFor([])).filter(
      (entry) => entry.id !== "xai" && entry.id !== "openai",
    );
    expect(others.some((entry) => entry.modelSignIn || entry.modelConnections)).toBe(false);
  });

  it("offers ChatGPT sign-in and existing OpenAI Codex connections under OpenAI voice", async () => {
    const emptyCatalog = await catalogFor([]);
    const openaiSignIn = emptyCatalog.find((entry) => entry.id === "openai");
    expect(openaiSignIn?.modelSignIn).toBe(
      adapters.listPiCatalog().find((model) => model.provider === "openai-codex" && model.signIn)
        ?.oauthLabel,
    );
    expect(openaiSignIn?.modelSignInProvider).toBe("openai-codex");

    const codexCred = {
      ...xaiModelCredential,
      id: "codex-1",
      provider: "openai-codex",
      label: "ChatGPT",
    };
    const withCodex = (await catalogFor([codexCred])).find((entry) => entry.id === "openai");
    expect(withCodex).toMatchObject({
      modelConnection: true,
      modelConnections: [{ id: "codex-1", label: "OpenAI Codex (ChatGPT)" }],
    });
    expect(withCodex).not.toHaveProperty("modelSignIn");
  });

  it("offers neither connections nor a sign-in for a model provider the deployment refuses", async () => {
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "openrouter");
    for (const credentials of [[], [xaiModelCredential]]) {
      const catalog = await catalogFor(credentials);
      const xai = catalog.find((entry) => entry.id === "xai");
      expect(xai).toBeDefined();
      expect(xai).not.toHaveProperty("modelConnections");
      expect(xai).not.toHaveProperty("modelSignIn");
      const openai = catalog.find((entry) => entry.id === "openai");
      expect(openai?.realtimeModels?.map((model) => model.id)).toEqual([
        "gpt-realtime",
        "gpt-live",
      ]);
    }
  });
});

describe("persistVoiceCredential through a model connection", () => {
  function linkedDeps(
    modelCredentials = [xaiModelCredential],
    plaintexts: Record<string, string> = { "model-secret": "xai-model-key" },
  ) {
    const tx = {
      userVoiceCredential: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "cred-1", provider: "xai" }),
      },
      secret: { create: vi.fn().mockResolvedValue({ id: "voice-secret" }) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      $queryRaw: vi.fn().mockResolvedValue([{ locked: 1 }]),
    };
    const deps = modelConnectionDeps(
      plaintexts,
      { $transaction: vi.fn((run: (client: typeof tx) => unknown) => run(tx)) },
      modelCredentials,
    );
    return { deps: deps as unknown as VoiceDeps, put: deps.secrets.put };
  }

  function stubProvider() {
    const verify = vi.fn().mockResolvedValue({ ok: true });
    const listVoices = vi.fn().mockResolvedValue([{ id: "eve", label: "Eve" }]);
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({ verify, listVoices } as never);
    vi.spyOn(db, "selectVoicePreference").mockResolvedValue(undefined as never);
    return { verify, listVoices };
  }

  it("checks a blank key against the model connection but stores only the link", async () => {
    const { verify, listVoices } = stubProvider();
    const { deps, put } = linkedDeps();

    const saved = await persistVoiceCredential(deps, actor, { provider: "xai", plaintext: "" });

    expect(verify).toHaveBeenCalledWith("xai-model-key", expect.anything());
    expect(listVoices).toHaveBeenCalledWith("xai-model-key", expect.anything(), {});
    expect(put).toHaveBeenCalledWith(adapters.modelConnectionVoiceSecret(), expect.anything());
    expect(JSON.stringify(put.mock.calls)).not.toContain("xai-model-key");
    expect(saved).toMatchObject({ provider: "xai", hasKey: false, voiceId: "eve" });
  });

  it("lists the voices of the speech model it is connected with", async () => {
    const { listVoices } = stubProvider();
    const input = { provider: "openrouter", plaintext: "or-key-123", speechModel: "a/b" };
    await persistVoiceCredential(linkedDeps().deps, actor, input);
    expect(listVoices).toHaveBeenCalledWith("or-key-123", expect.anything(), { model: "a/b" });
  });

  it("links the model connection the user chose and checks it with that one's key", async () => {
    const { verify } = stubProvider();
    const chosen = { ...xaiModelCredential, id: "model-cred-2", secretId: "model-secret-2" };
    const { deps, put } = linkedDeps([xaiModelCredential, chosen], {
      "model-secret": "xai-model-key",
      "model-secret-2": "xai-second-key",
    });

    const saved = await persistVoiceCredential(deps, actor, {
      provider: "xai",
      plaintext: "",
      modelCredentialId: "model-cred-2",
    });

    expect(verify).toHaveBeenCalledWith("xai-second-key", expect.anything());
    expect(put).toHaveBeenCalledWith(
      adapters.modelConnectionVoiceSecret("model-cred-2"),
      expect.anything(),
    );
    expect(saved).toMatchObject({ hasKey: false, modelCredentialId: "model-cred-2" });
  });

  it("refuses a model connection that is not the account's connection to that provider", async () => {
    const { verify } = stubProvider();
    const { deps, put } = linkedDeps([
      xaiModelCredential,
      { ...xaiModelCredential, id: "openai-cred", provider: "openai" },
    ]);

    for (const modelCredentialId of ["openai-cred", "someone-elses"]) {
      await expect(
        persistVoiceCredential(deps, actor, {
          provider: "xai",
          plaintext: "",
          modelCredentialId,
        }),
      ).rejects.toMatchObject({ message: "Connect xAI in Models settings." });
    }
    expect(verify).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("uses a key the user enters instead of the model connection", async () => {
    const { verify } = stubProvider();
    const { deps, put } = linkedDeps();

    const saved = await persistVoiceCredential(deps, actor, {
      provider: "xai",
      plaintext: "xai-own-key",
    });

    expect(verify).toHaveBeenCalledWith("xai-own-key", expect.anything());
    expect(put).toHaveBeenCalledWith("xai-own-key", expect.anything());
    expect(saved.hasKey).toBe(true);
  });

  it("asks to connect the model provider first when there is no model connection", async () => {
    const { verify } = stubProvider();
    const { deps, put } = linkedDeps([]);

    await expect(
      persistVoiceCredential(deps, actor, { provider: "xai", plaintext: "" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Connect xAI in Models settings." });
    expect(verify).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("explains a model connection that fails to refresh instead of failing silently", async () => {
    const { verify } = stubProvider();
    const { deps, put } = linkedDeps();
    vi.spyOn(adapters, "resolveVoiceKey").mockRejectedValueOnce(new Error("refresh timed out"));

    await expect(
      persistVoiceCredential(deps, actor, { provider: "xai", plaintext: "" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Couldn't use the xAI connection from Models. Try again.",
    });
    expect(verify).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("asks for a key when xAI refuses the model connection, not to check a key never typed", async () => {
    const { verify } = stubProvider();
    verify.mockResolvedValueOnce({
      ok: false,
      message: "xAI rejected that key.",
      code: "VOICE_KEY_REJECTED",
    });
    const { deps, put } = linkedDeps();

    await expect(
      persistVoiceCredential(deps, actor, { provider: "xai", plaintext: "" }),
    ).rejects.toMatchObject({
      message: "xAI didn't accept the Models connection for voice. Paste an API key.",
    });
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "spent credit",
      message: "You have run out of credits or need a Grok subscription",
      code: "VOICE_OUT_OF_CREDIT" as const,
    },
    { name: "a rate limit", message: "xAI is rate-limiting this account." },
    { name: "an outage", message: "checking that key failed (503)" },
  ])("keeps xAI's own words for $name", async ({ message, code }) => {
    const { verify } = stubProvider();
    verify.mockResolvedValueOnce({ ok: false, message, code });
    const { deps } = linkedDeps();

    await expect(
      persistVoiceCredential(deps, actor, { provider: "xai", plaintext: "" }),
    ).rejects.toMatchObject({ message });
  });

  it("connects OpenAI voice directly with a ChatGPT sign-in without an API key", async () => {
    const jwtPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } }),
    ).toString("base64url");
    const token = `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`;
    const signIn = adapters.serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: token,
        refresh: "chatgpt-refresh",
        expires: Date.now() + 60 * 60_000,
      },
    });
    const codexCred = {
      ...xaiModelCredential,
      id: "codex-1",
      provider: "openai-codex",
      label: "ChatGPT",
      secretId: "codex-secret",
    };
    const select = vi.spyOn(db, "selectVoicePreference").mockResolvedValue(undefined as never);
    const { deps, put } = linkedDeps([codexCred], { "codex-secret": signIn });
    const saved = await persistVoiceCredential(deps, actor, {
      provider: "openai",
      plaintext: "",
      modelCredentialId: "codex-1",
    });
    expect(put).toHaveBeenCalledWith(
      adapters.modelConnectionVoiceSecret("codex-1", "openai-codex"),
      expect.anything(),
    );
    expect(select).toHaveBeenCalledWith(
      expect.anything(),
      { userId: actor.userId, spaceId: actor.spaceId, scope: "account" },
      "cred-1",
      "cove",
      undefined,
      "gpt-live-chatgpt",
    );
    expect(saved).toMatchObject({
      hasKey: false,
      modelCredentialId: "codex-1",
      realtimeModel: "gpt-live-chatgpt",
      realtimeOnly: true,
      voiceId: "cove",
    });
  });

  it("refuses speech and dictation on a ChatGPT-only link and skips inbound voice notes", async () => {
    const signIn = adapters.serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: "chatgpt-access-token",
        refresh: "chatgpt-refresh",
        expires: Date.now() + 60 * 60_000,
      },
    });
    const codexCred = {
      ...xaiModelCredential,
      id: "codex-1",
      provider: "openai-codex",
      secretId: "codex-secret",
    };
    const deps = modelConnectionDeps(
      {
        "voice-secret": adapters.modelConnectionVoiceSecret("codex-1", "openai-codex"),
        "codex-secret": signIn,
      },
      {
        spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
        userVoicePreference: {
          findFirst: vi.fn().mockResolvedValue({
            isDefault: true,
            voiceId: "cove",
            speechModel: null,
            realtimeModel: "gpt-live-chatgpt",
            credential: { id: "cred-1", provider: "openai", secretId: "voice-secret" },
          }),
        },
      },
      [codexCred],
    ) as unknown as VoiceDeps;
    await expect(synthesizeVoice(deps, actor, { text: "hello" })).rejects.toThrow(
      "only supports live calls",
    );
    await expect(
      transcribeVoice(deps, actor, { audio: new Uint8Array([1, 2]), mimeType: "audio/webm" }),
    ).rejects.toThrow("only supports live calls");
    await expect(
      transcribeInboundVoice(deps, actor, { audio: new Uint8Array([1, 2]), mimeType: "audio/ogg" }),
    ).resolves.toBeNull();
    await expect(effectiveVoiceStatus(deps, actor)).resolves.toMatchObject({
      provider: "openai",
      realtime: true,
      realtimeOnly: true,
      transcribe: false,
    });
  });

  it("derives the linked ChatGPT call model even when a Space override kept an older call model", async () => {
    const signIn = adapters.serializeModelSecret({
      kind: "oauth",
      credential: {
        type: "oauth",
        access: "chatgpt-access-token",
        refresh: "chatgpt-refresh",
        expires: Date.now() + 60 * 60_000,
      },
    });
    const codexCred = {
      ...xaiModelCredential,
      id: "codex-1",
      provider: "openai-codex",
      secretId: "codex-secret",
    };
    const deps = modelConnectionDeps(
      {
        "voice-secret": adapters.modelConnectionVoiceSecret("codex-1", "openai-codex"),
        "codex-secret": signIn,
      },
      {
        spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue({ setting: "voice" }) },
        spaceVoicePreference: {
          findFirst: vi.fn().mockResolvedValue({
            isDefault: true,
            voiceId: "cove",
            speechModel: null,
            realtimeModel: "gpt-live",
            credential: { id: "cred-1", provider: "openai", secretId: "voice-secret" },
          }),
        },
      },
      [codexCred],
    ) as unknown as VoiceDeps;
    const loaded = await loadDefaultVoiceCredential(deps, actor);
    expect(loaded?.realtimeOnly).toBe(true);
    expect(loaded?.cred.realtimeModel).toBe("gpt-live-chatgpt");
  });
});

describe("linked voice failures", () => {
  it.each([true, false])(
    "keeps rate limits distinct from key failures (linked %s)",
    async (linked) => {
      await expect(
        withVoiceConnection("xai", linked, async () => {
          throw new adapters.VoiceProviderRefusedError("private response", 429);
        }),
      ).rejects.toMatchObject({
        kind: "TOO_MANY_REQUESTS",
        code: "VOICE_RATE_LIMITED",
        message: expect.not.stringContaining("private response"),
      });
    },
  );

  it("hides refresh and provider response text", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", level: "warn", sinks: [sink] }));
    try {
      await expect(
        withVoiceConnection("xai", true, async () => {
          throw new Error("private provider response");
        }),
      ).rejects.toThrow("Couldn't use the xAI connection from Models. Try again.");
      expect(JSON.stringify(sink.events)).not.toContain("private provider response");
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }
  });

  it("offers disconnect and a key when a linked bearer is rejected", async () => {
    await expect(
      withVoiceConnection("xai", true, async () => {
        throw new VoiceAccountError("VOICE_KEY_REJECTED", "check the key");
      }),
    ).rejects.toMatchObject({
      code: "VOICE_KEY_REJECTED",
      message:
        "xAI didn't accept the Models connection for voice. Disconnect and paste an API key.",
    });
  });
});
