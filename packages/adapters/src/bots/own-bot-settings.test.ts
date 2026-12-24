import { VoiceAccountError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ModelSelection from "../models/model-selection.js";
import { validateBotModelChange } from "../models/model-selection.js";
import type { FleetPrepareDeps } from "../tools/fleet-tools.js";
import {
  prepareOwnBotSettings,
  readOwnBotSettings,
  resolveVoiceChoice,
  updateOwnBotFromTool,
} from "./own-bot-settings.js";

vi.mock("../models/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSelection>()),
  validateBotModelChange: vi.fn(),
}));

const validate = vi.mocked(validateBotModelChange);
const scope = { userId: "user-1", spaceId: "space-1" };

const customServer = {
  id: "cred-custom",
  provider: "openai-compatible",
  label: "Home server",
  secretId: "secret-custom",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  userPreferences: [],
};
const customSecret = JSON.stringify({
  kind: "openai_compatible",
  baseUrl: "http://models.example.test/v1",
  enabledModelIds: ["local-qwen"],
});

function deps({ withCustomServer = false, manyServers = 0 } = {}): FleetPrepareDeps {
  const credential = {
    id: "cred-google",
    provider: "google",
    label: "Google",
    secretId: "secret-google",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    userPreferences: [],
  };
  const servers = Array.from({ length: manyServers }, (_, i) => ({
    ...customServer,
    id: `cred-many-${i}`,
    label: `Server ${i}`,
    secretId: `secret-many-${i}`,
  }));
  const manySecret = (server: string) =>
    JSON.stringify({
      kind: "openai_compatible",
      baseUrl: "http://models.example.test/v1",
      // Quotes and backslashes double in size once serialized.
      enabledModelIds: Array.from({ length: 15 }, (_, i) => `local"\\model-${server}-${i}`),
    });
  const credentials = [credential, ...(withCustomServer ? [customServer] : []), ...servers];
  const prisma = {
    spacePolicy: { findUnique: async () => null },
    userModelCredential: { findMany: vi.fn(async () => credentials) },
    userModelPreference: { findMany: vi.fn(async () => []) },
    secret: {
      findMany: vi.fn(async () =>
        credentials.map((row) => ({ id: row.secretId, ciphertext: row.secretId })),
      ),
    },
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    modelChange: {
      secretStore: {
        load: async (ciphertext: string) =>
          ciphertext === customServer.secretId
            ? customSecret
            : ciphertext.startsWith("secret-many-")
              ? manySecret(ciphertext)
              : "fake-api-key",
      },
      refreshExpiredCredential: vi.fn(),
      defaultModel: async () => ({ provider: "google", model: "gemini-3.8-flash" }),
    },
  };
}

const bot = {
  name: "Scout",
  description: "Finds papers",
  instructions: "Cite sources.",
  color: "#8B5CF6",
  notifyOnFinish: true,
  dailyCheckIns: true,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  autoSpeak: false,
  voiceId: null,
  replyMode: "chat",
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  memoryScope: null,
  disabledBuiltinTools: [] as string[],
};

beforeEach(() => {
  validate.mockReset();
  validate.mockImplementation(async (_deps, input) => ({
    ok: true,
    provider: input.provider,
    model: input.model,
    thinkingLevel: input.thinkingLevel ?? null,
  }));
});

/** A settings read that must succeed. */
async function readSettings(bot: Parameters<typeof readOwnBotSettings>[2], offset?: number) {
  const settings = await readOwnBotSettings(deps(), scope, bot, offset);
  if ("error" in settings) throw new Error(settings.error);
  return settings;
}

describe("readOwnBotSettings", () => {
  it("returns the current settings and the values the bot can pick", async () => {
    const settings = await readSettings(bot);
    expect(settings).toMatchObject({
      name: "Scout",
      instructions: "Cite sources.",
      avatar: "#8B5CF6",
      notifyOnFinish: true,
      dailyCheckIns: true,
      model: "Google: Gemini 3.8 Flash (default)",
      thinkingLevel: "default",
      readAloud: false,
      voice: "default",
      replyMode: "chat",
      teamChatAmbientEnabled: false,
      disabledTools: [],
      thinkingLevels: ["low", "medium", "high"],
    });
    expect(settings.models).toEqual([
      expect.objectContaining({
        provider: "Google",
        ids: expect.arrayContaining(["google/gemini-3.8-flash"]),
      }),
    ]);
    expect(settings.models[0]!.ids.length).toBeLessThanOrEqual(15);
  });

  it("reports the model a Space locks, as its runs use it", async () => {
    const locked = deps();
    Object.assign(locked.prisma, {
      spacePolicy: {
        findUnique: async () => ({
          modelProvider: "google",
          modelId: "gemini-3.8-flash",
          membersCreateBots: true,
          restrictTools: false,
          allowedTools: [],
          meetingActions: [],
        }),
      },
    });
    const own = { ...bot, modelProvider: "hosted", modelId: "other" };
    expect(await readOwnBotSettings(locked, scope, own)).toMatchObject({
      model: "Google: Gemini 3.8 Flash",
    });
  });

  it("lists a custom server's models beside the catalog's, as the model pickers do", async () => {
    const settings = await readOwnBotSettings(deps({ withCustomServer: true }), scope, bot);
    if ("error" in settings) throw new Error(settings.error);
    expect(settings.models).toContainEqual({
      provider: "Home server",
      ids: ["openai-compatible/local-qwen"],
    });
  });

  it("bounds the listed models so many connections still leave room for the settings", async () => {
    const many = await readOwnBotSettings(deps({ manyServers: 40 }), scope, bot);
    if ("error" in many) throw new Error(many.error);
    expect(many.instructions).toBe(bot.instructions);
    expect(JSON.stringify(many.models).length).toBeLessThanOrEqual(4_000);
    expect(many.models.some((group) => group.more)).toBe(true);
    // Every connection lists at least one id, even though the catalog's providers come first.
    expect(many.models.filter((group) => group.provider.startsWith("Server "))).toHaveLength(40);
    for (const group of many.models) expect(group.ids.length).toBeGreaterThan(0);
  });

  it("counts the providers whose names no longer fit instead of overflowing the read", async () => {
    const many = await readOwnBotSettings(deps({ manyServers: 300 }), scope, bot);
    if ("error" in many) throw new Error(many.error);
    expect(JSON.stringify(many.models).length).toBeLessThanOrEqual(4_000);
    expect(many.moreProviders).toBeGreaterThan(0);
  });

  it("pages long instructions, naming the window and the next offset", async () => {
    const long = { ...bot, instructions: "x".repeat(19_000) };
    const first = await readSettings(long);
    const second = await readSettings(long, 8_000);
    const last = await readSettings(long, 16_000);
    expect(first.instructions).toBe("x".repeat(8_000));
    expect(first.instructionsLength).toBe(19_000);
    expect(first.instructionsOffset).toBe(0);
    expect(first.instructionsNextOffset).toBe(8_000);
    expect(second.instructionsOffset).toBe(8_000);
    expect(second.instructionsNextOffset).toBe(16_000);
    expect(last.instructions).toBe("x".repeat(3_000));
    expect(last.instructionsNextOffset).toBeNull();
    expect([first, second, last].map((page) => page.instructions).join("")).toBe(long.instructions);
    for (const page of [first, second, last]) {
      expect(JSON.stringify(page).length).toBeLessThan(12_000);
    }
  });

  it("shrinks pages until the whole serialized result fits, whole characters only", async () => {
    const long = {
      ...bot,
      description: '"\\\n\t'.repeat(1_000),
      instructions: 'x"\n\\😀'.repeat(3_300),
    };
    type Page = Awaited<ReturnType<typeof readSettings>>;
    const pages: Page[] = [];
    let offset = 0;
    for (;;) {
      const page = await readSettings(long, offset);
      pages.push(page);
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(10_000);
      const last = page.instructions!.charCodeAt(page.instructions!.length - 1);
      expect(last < 0xd800 || last > 0xdbff).toBe(true);
      const next = page.instructionsNextOffset;
      if (next === null || next === undefined) break;
      offset = next;
    }
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.map((page) => page.instructions).join("")).toBe(long.instructions);
  });

  it("pages short instructions when escaping and the description overflow the result", async () => {
    const heavy = { ...bot, description: "d".repeat(4_000), instructions: '"\n'.repeat(2_500) };
    let text = "";
    let offset: number | null | undefined = 0;
    while (typeof offset === "number") {
      const page = await readSettings(heavy, offset);
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(10_000);
      expect(page.instructionsLength).toBe(5_000);
      text += page.instructions;
      offset = page.instructionsNextOffset;
    }
    expect(text).toBe(heavy.instructions);
  });

  it("leaves long team chat rules out of a page of instructions", async () => {
    const settings = await readSettings({
      ...bot,
      description: "d".repeat(4_000),
      teamChatRules: '"'.repeat(4_000),
      instructions: "x".repeat(19_000),
    });
    expect(settings).toMatchObject({ instructionsOffset: 0 });
    expect(settings).not.toHaveProperty("teamChatRules");
  });

  it("refuses a read when the rest of the settings leave no room for instructions", async () => {
    const crowded = { ...bot, description: '"'.repeat(6_000), instructions: "x".repeat(19_000) };
    const settings = await readOwnBotSettings(deps(), scope, crowded);
    expect(settings).toEqual({
      error: "Your settings are too large to read your instructions: shorten your description.",
    });
  });

  it("returns longer instructions whole while the result still fits", async () => {
    const mid = { ...bot, instructions: "x".repeat(9_000) };
    const settings = await readSettings(mid);
    expect(settings.instructions).toBe(mid.instructions);
    expect(settings).not.toHaveProperty("instructionsLength");
  });

  it("keeps short instructions in one page with no paging fields", async () => {
    const settings = await readSettings(bot, 5);
    expect(settings.instructions).toBe("Cite sources.");
    expect(settings).not.toHaveProperty("instructionsLength");
    expect(settings).not.toHaveProperty("instructionsOffset");
    expect(settings).not.toHaveProperty("instructionsNextOffset");
  });
});

describe("prepareOwnBotSettings", () => {
  it("switches to a custom server's model by its id, as to a catalog model", async () => {
    expect(
      await prepareOwnBotSettings(deps({ withCustomServer: true }), scope, bot, {
        model: "local-qwen",
      }),
    ).toEqual({
      data: { modelProvider: "openai-compatible", modelId: "local-qwen", thinkingLevel: null },
    });
  });

  it("resolves a loose model name and keeps a thinking level the new model supports", async () => {
    const result = await prepareOwnBotSettings(
      deps(),
      scope,
      { modelProvider: "google", modelId: "gemini-3.7-flash", thinkingLevel: "high" },
      { model: "Gemini Flash" },
    );
    expect(result).toEqual({
      data: { modelProvider: "google", modelId: "gemini-3.8-flash", thinkingLevel: "high" },
    });
    expect(validate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        provider: "google",
        model: "gemini-3.8-flash",
        thinkingLevel: "high",
        current: { provider: "google", model: "gemini-3.7-flash" },
      }),
    );
  });

  it("falls back to the new model's default level when the current one is unsupported", async () => {
    validate.mockImplementationOnce(async () => ({ ok: false, error: "Unsupported" }));
    const result = await prepareOwnBotSettings(
      deps(),
      scope,
      { modelProvider: null, modelId: null, thinkingLevel: "xhigh" },
      { model: "gemini-3.8-flash" },
    );
    expect(result).toEqual({
      data: { modelProvider: "google", modelId: "gemini-3.8-flash", thinkingLevel: null },
    });
  });

  it("returns the settings check's refusal for a level the user asked for", async () => {
    validate.mockImplementation(async () => ({
      ok: false,
      error: "Thinking level must be one of: low, medium, high",
    }));
    expect(await prepareOwnBotSettings(deps(), scope, bot, { thinkingLevel: "minimal" })).toEqual({
      error: "Thinking level must be one of: low, medium, high",
    });
    expect(validate).toHaveBeenCalledOnce();
  });

  it("checks a thinking level under a Space's locked model against that model", async () => {
    const locked = deps();
    Object.assign(locked.prisma, {
      spacePolicy: {
        findUnique: async () => ({
          modelProvider: "hosted",
          modelId: "locked",
          membersCreateBots: true,
          restrictTools: false,
          allowedTools: [],
          meetingActions: [],
        }),
      },
    });
    const own = { modelProvider: "google", modelId: "gemini-3.8-flash", thinkingLevel: null };
    // The bot follows the Space's model from then on, so the level it asked for applies.
    expect(await prepareOwnBotSettings(locked, scope, own, { thinkingLevel: "high" })).toEqual({
      data: { modelProvider: null, modelId: null, thinkingLevel: "high" },
    });
    expect(validate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ provider: "hosted", model: "locked", thinkingLevel: "high" }),
    );
    validate.mockImplementation(async () => ({ ok: false, error: "Unsupported level" }));
    expect(await prepareOwnBotSettings(locked, scope, own, { thinkingLevel: "xhigh" })).toEqual({
      error: "Unsupported level",
    });
  });

  it("refuses values outside the allowed ones before any check", async () => {
    expect(await prepareOwnBotSettings(deps(), scope, bot, { thinkingLevel: "turbo" })).toEqual({
      error: expect.stringContaining("thinkingLevel must be one of"),
    });
    expect(await prepareOwnBotSettings(deps(), scope, bot, { readAloud: "yes" })).toEqual({
      error: "readAloud must be true or false.",
    });
    expect(validate).not.toHaveBeenCalled();
  });

  it("does not touch the model when only read-aloud changes", async () => {
    expect(await prepareOwnBotSettings(deps(), scope, bot, { readAloud: true })).toEqual({
      data: { autoSpeak: true },
    });
    expect(validate).not.toHaveBeenCalled();
  });

  it("says which provider to connect for a model it cannot run", async () => {
    expect(await prepareOwnBotSettings(deps(), scope, bot, { model: "Claude Sonnet" })).toEqual({
      error: expect.stringContaining("Anthropic"),
    });
    expect(validate).not.toHaveBeenCalled();
  });
});

const voices = [
  { id: "voice-rachel", label: "Rachel" },
  { id: "voice-adam", label: "Adam - Deep Narrator" },
  { id: "voice-adam-2", label: "Adam - Calm" },
  { id: "voice-sumire", label: "菫 清楚" },
];

describe("resolveVoiceChoice", () => {
  it.each([
    ["rachel", "voice-rachel"],
    ["voice-rachel", "voice-rachel"],
    ["Deep narrator", "voice-adam"],
    ["菫", "voice-sumire"],
    ["default", null],
  ])("resolves %s", (query, voiceId) => {
    expect(resolveVoiceChoice(voices, query)).toEqual({ ok: true, voiceId });
  });

  it("asks which one when several match, and lists voices when none do", () => {
    expect(resolveVoiceChoice(voices, "Adam")).toEqual({
      ok: false,
      error: expect.stringContaining("Adam - Deep Narrator, Adam - Calm"),
    });
    expect(resolveVoiceChoice(voices, "Bella")).toEqual({
      ok: false,
      error:
        'No voice matches "Bella". Voices: Rachel, Adam - Deep Narrator, Adam - Calm, 菫 清楚.',
    });
  });

  it("bounds the echoed query in errors", () => {
    const huge = "b".repeat(60_000);
    const result = resolveVoiceChoice(voices, huge);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeLessThan(500);
  });
});

describe("prepareOwnBotSettings voice", () => {
  it("returns an error the bot can act on when listing voices fails", async () => {
    const failing = async () => {
      throw new Error("provider timeout");
    };
    expect(await prepareOwnBotSettings(deps(), scope, bot, { voice: "Rachel" }, failing)).toEqual({
      error: "Could not list voices right now; try again.",
    });
    const refused = async () => {
      throw new VoiceAccountError(undefined, "The voice provider rejected the API key.");
    };
    expect(await prepareOwnBotSettings(deps(), scope, bot, { voice: "Rachel" }, refused)).toEqual({
      error: "The voice provider rejected the API key.",
    });
  });

  it("resets to the default voice without a voice provider", async () => {
    expect(
      await prepareOwnBotSettings(deps(), scope, bot, { voice: "default" }, async () => null),
    ).toEqual({ data: { voiceId: null } });
  });

  it("lists voices only when a voice is asked for and stores the match", async () => {
    const list = vi.fn(async () => voices);
    expect(await prepareOwnBotSettings(deps(), scope, bot, { readAloud: true }, list)).toEqual({
      data: { autoSpeak: true },
    });
    expect(list).not.toHaveBeenCalled();
    expect(await prepareOwnBotSettings(deps(), scope, bot, { voice: "Rachel" }, list)).toEqual({
      data: { voiceId: "voice-rachel" },
    });
  });

  it("asks for a voice connection when there is none", async () => {
    expect(
      await prepareOwnBotSettings(deps(), scope, bot, { voice: "Rachel" }, async () => null),
    ).toEqual({ error: "Connect a voice provider first." });
  });
});

it("update_bot persists a daily check-in opt-out and returns the saved value", async () => {
  const findUniqueOrThrow = vi.fn(async () => ({
    id: "bot-1",
    ...bot,
    color: "#000000",
    notifyOnFinish: true,
    dailyCheckIns: false,
  }));
  const update = vi.fn(async () => ({
    id: "bot-1",
    name: "Scout",
    description: "",
    color: "#000000",
    notifyOnFinish: true,
    dailyCheckIns: false,
  }));
  const tx = {
    $queryRaw: vi.fn(async () => [{ nextMessageSeq: 1 }]),
    bot: { update },
    thread: { update: vi.fn(async () => ({ nextEventSeq: 2 })) },
    event: { create: vi.fn(async () => ({ id: "event-1", createdAt: new Date(0) })) },
    run: { updateMany: vi.fn(async () => ({ count: 0 })) },
    threadRead: { upsert: vi.fn() },
  };
  const result = await updateOwnBotFromTool(
    {
      prisma: {
        spacePolicy: { findUnique: async () => null },
        $transaction: vi.fn(async (write: (client: typeof tx) => Promise<unknown>) => write(tx)),
        thread: { findUnique: vi.fn(async () => ({ id: "thread-1" })) },
        bot: {
          findUniqueOrThrow,
          findUnique: vi.fn(async () => ({ conversationMode: "shared", notifyOnFinish: true })),
        },
        threadRead: { findFirst: vi.fn(async () => null) },
      },
      events: { append: vi.fn(), notify: vi.fn(async () => undefined) },
    } as never,
    { id: "run-1", userId: "user-1", spaceId: "space-1", sourceMessageId: null },
    "thread-1",
    { id: "bot-1", name: "Scout" },
    { dailyCheckIns: false },
    {} as never,
  );
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { dailyCheckIns: false } }));
  expect(result).toMatchObject({ ok: true, dailyCheckIns: false });
  expect((await readSettings({ ...bot, dailyCheckIns: false })).dailyCheckIns).toBe(false);
});

it("refuses a profile edit when access changed after the run started", async () => {
  const update = vi.fn();
  const result = await updateOwnBotFromTool(
    {
      prisma: {
        thread: { findUnique: vi.fn(async () => ({ id: "thread-1" })) },
        $transaction: (write: (tx: unknown) => Promise<unknown>) =>
          write({
            $queryRaw: async () => [
              { id: "thread-1", userId: "owner", access: "space", spaceRole: "user" },
            ],
            bot: { update },
          }),
      },
    } as never,
    { id: "run-1", userId: "user-1", spaceId: "space-1", sourceMessageId: null },
    "thread-1",
    { id: "bot-1", name: "Scout" },
    { name: "Changed" },
    {} as never,
  );
  expect(result).toHaveProperty("error");
  expect(update).not.toHaveBeenCalled();
});
