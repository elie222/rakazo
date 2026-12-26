import { encodeExternalLoginReference } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRoutineScript } from "./routine-script.js";
import { scriptHoldsSecret, visibleCodeModeActivity } from "./script-source.js";

afterEach(() => vi.unstubAllEnvs());

const owner = { spaceId: "space", userId: "owner" };
const routine = { id: "routine", botId: "bot" };
const at = new Date();

type Saved = { code?: string; writtenBy?: string; status?: string; quiet?: boolean };

/** Runs newest first; `usage` maps a run to [total calls, measured calls, tokens]. */
function read(saved: Saved[], usage: Record<string, [number, number, number]> = {}) {
  // Availability only checks that the executable exists; nothing runs here.
  vi.stubEnv("CODE_MODE_DENO", process.execPath);
  vi.stubEnv("CODE_MODE_BOT_IDS", "");
  const code = saved[0]?.code ?? "return 1";
  const findMany = vi.fn().mockResolvedValue(
    saved.map(({ status = "completed", writtenBy, quiet = false }, i) => ({
      id: i === 5 ? "writer" : `run-${i}`,
      threadId: "thread",
      status,
      createdAt: at,
      startedAt: at,
      task: {
        routineScriptInfo: writtenBy
          ? { writtenBy, generation: 0, replay: writtenBy !== `run-${i}`, quiet }
          : null,
      },
    })),
  );
  const findFirst = vi.fn().mockImplementation(({ where }) =>
    where.id !== "run-0"
      ? { id: where.id, createdAt: at }
      : {
          thread: { historyCompactionGeneration: 0 },
          routine: { prompt: "daily" },
          task: { prompt: "daily", routineScript: JSON.stringify({ key: "key", code }) },
        },
  );
  const credentials = vi.fn().mockResolvedValue([]);
  const store = { load: vi.fn() };
  const entry = {
    source: code,
    runId: "run-0",
    replay: true,
    durationMs: 1,
    inputBytes: 1,
    outputBytes: 0,
    calls: [],
    outcome: "returned",
  };
  const message = vi.fn().mockResolvedValue(null);
  const prisma = {
    run: { findMany, findFirst },
    message: { findFirst: message },
    task: { findFirst: async () => ({ codeModeActivity: JSON.stringify([entry]) }) },
    spaceSettingOverride: { findUnique: async () => null },
    vaultCredential: { findMany: credentials },
    $queryRaw: async () =>
      Object.entries(usage).map(([id, [calls, measured, tokens]]) => ({
        id,
        total: calls === measured ? tokens : null,
      })),
  } as unknown as PrismaClient;
  return {
    credentials,
    store,
    findMany,
    findFirst,
    message,
    result: () => readRoutineScript(prisma, store, owner, routine),
    activity: async () => {
      message.mockResolvedValueOnce({ runId: "run-0", thread: { memberBotId: "bot" } });
      findFirst.mockResolvedValueOnce({ task: { codeModeActivity: JSON.stringify([entry]) } });
      return (await visibleCodeModeActivity(prisma, store, owner, "message", "thread"))[0]?.source;
    },
  };
}

describe("reading a routine's saved script", () => {
  it("shows the owner's private script and its last replay", async () => {
    const { findFirst, result } = read([{ writtenBy: "writer" }]);
    expect(await result()).toEqual({
      code: "return 1",
      replay: { at: at.toISOString(), replied: false },
    });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({
      ...owner,
      thread: { userId: "owner", groupId: null, memberUserId: "owner", memberBotId: "bot" },
    });
  });

  it("compares the writing run with measured replays of its script", async () => {
    const { findFirst, result } = read(
      [
        { writtenBy: "writer" },
        { writtenBy: "writer", quiet: true }, // no model call: a real zero
        { writtenBy: "writer" }, // unmeasured
        { writtenBy: "other" },
        {}, // saved before the writer was recorded
        { writtenBy: "writer" }, // the writing run itself, when it is still recent
      ],
      { writer: [2, 2, 100], "run-0": [1, 1, 300], "run-2": [2, 1, 50], "run-3": [1, 1, 9000] },
    );
    expect((await result())?.tokens).toEqual({ writing: 100, replaying: 150 });
    expect(findFirst.mock.calls[1]![0].where).toMatchObject({ id: "writer", ...owner });
  });

  it("withholds a credential and drops a script the latest run did not keep", async () => {
    const code = `const token = "ghp_${"a1B2".repeat(10)}"`;
    // A writing run is not a replay of itself.
    expect(await read([{ code, writtenBy: "run-0" }]).result()).toEqual({ code: null });
    expect(await read([{ status: "failed" }, {}]).result()).toBeUndefined();
  });

  it("reads a writer outside the recent window without treating missing measurements as zero", async () => {
    const { result, message } = read([{ writtenBy: "older" }, { writtenBy: "older" }], {
      older: [1, 1, 100],
      "run-0": [1, 1, 150],
    });
    message.mockResolvedValue({ id: "reply" });
    expect(await result()).toMatchObject({
      replay: { replied: true },
      tokens: { writing: 100, replaying: 150 },
    });
  });
  it("shows legacy replay activity without inventing a baseline", async () => {
    expect(await read([{}]).result()).toEqual({
      code: "return 1",
      replay: { at: at.toISOString(), replied: false },
    });
  });
  it.each(["p+4", encodeURIComponent("p+4"), Buffer.from("p+4").toString("base64"), "visible"])(
    "rechecks existing source against a newly saved login (%s)",
    async (value) => {
      const code = `return '${value}'`;
      const { result, activity, credentials, store } = read([{ code, writtenBy: "run-0" }]);
      expect((await result())?.code).toBe(code);
      expect(await activity()).toBe(code);
      credentials.mockResolvedValue([{ auth: { type: "login" }, ciphertext: "item" }]);
      store.load.mockResolvedValue(
        JSON.stringify({
          fields: [
            { label: "Password", hidden: true, value: "p+4" },
            { label: "User", hidden: false, value: "visible" },
          ],
        }),
      );
      const safe = read([{}]);
      safe.credentials.mockResolvedValue([{ auth: { type: "login" }, ciphertext: "item" }]);
      safe.store.load.mockImplementation(store.load);
      expect((await safe.result())?.code).toBe("return 1");
      expect((await result())?.code).toBeNull();
      expect(await activity()).toBeNull();
      store.load.mockRejectedValue(new Error("offline"));
      expect((await result())?.code).toBeNull();
      expect(await activity()).toBeNull();
    },
  );
  it("withholds unprefixed tokens and unavailable vault checks on both reads", async () => {
    const token = read([{ code: `return '${"a1BC29defZ".repeat(4)}'` }]);
    expect((await token.result())?.code).toBeNull();
    expect(await token.activity()).toBeNull();
    const safe = read([{}]);
    safe.credentials.mockRejectedValue(new Error("unavailable"));
    expect((await safe.result())?.code).toBeNull();
    expect(await safe.activity()).toBeNull();
  });
  it("does not need a provider's values to show unrelated scripts", async () => {
    const { credentials, store, result, activity } = read([{}]);
    credentials.mockResolvedValue([{ auth: { type: "login" }, ciphertext: "item" }]);
    store.load.mockResolvedValue(
      encodeExternalLoginReference({
        v: 1,
        connection: "test",
        item: "bank",
        fields: [{ label: "Password", hidden: true }],
      }),
    );
    expect((await result())?.code).toBe("return 1");
    expect(await activity()).toBe("return 1");
    store.load.mockRejectedValue(new Error("cannot open reference"));
    expect((await result())?.code).toBeNull();
    expect(await activity()).toBeNull();
  });
  it("does not check contacts, which the bot may read, and withholds beside an unknown item", async () => {
    const { result, credentials, store } = read([{}]);
    credentials.mockResolvedValue([{ auth: { type: "contact" }, ciphertext: "item" }]);
    expect((await result())?.code).toBe("return 1");
    expect(store.load).not.toHaveBeenCalled();
    credentials.mockResolvedValue([{ auth: { type: "new" }, ciphertext: "item" }]);
    expect((await result())?.code).toBeNull();
  });
  it.each([
    ["command", "return 'on'", "return 'off'", "on"],
    [
      "card",
      "return '4242 4242 4242 4242'",
      "return 1",
      '{"number":"4242424242424242","expMonth":1,"expYear":2030}',
    ],
    ["bearer", "return 'k-1'", "return 1", "k-1"],
  ])("withholds a saved %s value", async (type, code, safe, value) => {
    for (const [source, shown] of [
      [code, null],
      [safe, safe],
    ] as const) {
      const { result, credentials, store } = read([{ code: source! }]);
      credentials.mockResolvedValue([
        { auth: { type }, ciphertext: "item", name: "item", origin: "https://api.example.test" },
      ]);
      store.load.mockResolvedValue(value);
      expect((await result())?.code).toBe(shown);
    }
  });
  it("withholds a token joined from pieces", async () => {
    const code = `return "gh" + 'p_${"a1B2".repeat(10)}'`;
    expect((await read([{ code }]).result())?.code).toBeNull();
  });
  it("shows nothing with Code Mode off", async () => {
    const { findMany, result } = read([{}]);
    vi.stubEnv("CODE_MODE_DENO", "");
    expect(await result()).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("finding a secret in a script", () => {
  const secret = 'Hunter"2\\day';
  const holds = (code: string, value = secret) => scriptHoldsSecret({ code }, [value]);

  it.each([
    ["quoted", JSON.stringify(secret)],
    ["joined", `'Hunt' + "er\\"2" + '\\\\day'`],
    ["listed", `['Hunter"', '2\\\\day'].join("")`],
    ["template", `\`Hunt\${''}er"2\\\\day\``],
    ["escaped", String.raw`"\x48unter\u00222\u{5c}day"`],
    ["in a URL", `"https://example.test/?p=${encodeURIComponent(secret)}&x=1"`],
    ["percent-encoded letter", '"https://example.test/?p=%48unter%222%5cday"'],
    ["base64 beside a name", `"${Buffer.from(`me:${secret}`).toString("base64")}"`],
    ["hex", `"${Buffer.from(secret).toString("hex")}"`],
  ])("%s", (_name, text) => {
    expect(holds(`return ${text};`)).toBe(true);
  });

  it("leaves other scripts and short values that only look alike", () => {
    expect(holds('return tools.call({ name: "inbox", arguments: { day: 2 } });')).toBe(false);
    expect(holds("return 'p' + 4;", "p4")).toBe(false);
    expect(holds("return 'p4';", "p4")).toBe(true);
  });
});
