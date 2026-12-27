import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { encodeExternalLoginReference } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VAULT_UNLOCK_CONCURRENCY } from "../secrets/vault/vault-access.js";
import { readRoutineScript } from "./routine-script.js";
import { savedSecrets, secretFinder, visibleCodeModeActivity } from "./script-source.js";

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
      message.mockResolvedValueOnce({ runId: "run-0" });
      findFirst.mockResolvedValueOnce({ task: { codeModeActivity: JSON.stringify([entry]) } });
      const load = () => savedSecrets(prisma, store, owner);
      return (await visibleCodeModeActivity(prisma, owner, "message", "thread", load))[0]?.source;
    },
  };
}

const item = (type: string) => ({
  auth: { type },
  ciphertext: "item",
  name: "item",
  origin: "https://api.example.test",
});
const card = (number: string, cvc?: string) =>
  JSON.stringify({ number, cvc, expMonth: 1, expYear: 2030 });
const login = (field: { hidden: boolean; value: string }) =>
  JSON.stringify({ fields: [{ label: "Field", ...field }] });

describe("reading a routine's saved script", () => {
  it("shows the owner's private script and its last replay", async () => {
    const { findFirst, result } = read([{ writtenBy: "writer" }]);
    expect(await result()).toEqual({
      code: "return 1",
      replay: { at: at.toISOString(), replied: false },
    });
    expect(findFirst.mock.calls[0]![0].where).toMatchObject({
      ...owner,
      routine: { userId: "owner" },
      thread: { groupId: null },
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
  const password = "p+4 word";
  it.each([password, encodeURIComponent(password), Buffer.from(password).toString("base64")])(
    "rechecks existing source against a newly saved login (%s)",
    async (value) => {
      const code = `return '${value}'`;
      const { result, activity, credentials, store } = read([{ code, writtenBy: "run-0" }]);
      expect((await result())?.code).toBe(code);
      expect(await activity()).toBe(code);
      credentials.mockResolvedValue([{ auth: { type: "login" }, ciphertext: "item" }]);
      store.load.mockResolvedValue(login({ hidden: true, value: password }));
      expect((await result())?.code).toBeNull();
      expect(await activity()).toBeNull();
    },
  );
  it("skips one damaged item, and shows nothing while the vault can't be reached", async () => {
    const code = `return '${password}'`;
    for (const shown of [code, "return 1"]) {
      const { result, activity, credentials, store } = read([{ code: shown }]);
      const item = { auth: { type: "login" }, ciphertext: "item" };
      credentials.mockResolvedValue([{ ...item, ciphertext: "damaged" }, item]);
      store.load.mockImplementation(async (ciphertext: string) => {
        if (ciphertext === "damaged") throw new Error("Encrypted secret is malformed");
        return login({ hidden: true, value: password });
      });
      const expected = shown === code ? null : shown;
      expect((await result())?.code).toBe(expected);
      expect(await activity()).toBe(expected);
      for (const type of ["login", "command"]) {
        credentials.mockResolvedValue([{ ...item, auth: { type }, name: "item" }]);
        store.load.mockRejectedValue(new SecretStoreUnavailableError());
        expect((await result())?.code).toBeNull();
      }
      credentials.mockResolvedValue([{ ...item, ciphertext: "rkz1:key:value" }]);
      expect((await result())?.code).toBeNull();
      expect(await activity()).toBeNull();
    }
  });
  const token = `ghp_${"a1B2".repeat(10)}`;
  it.each([
    ["a Google Sheet ID", "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms", true],
    ["a Notion ID", "1429989fe8ac4effbc8f57f56486db54", true],
    ["a known token", token, false],
    ["a known token in a Basic header", `Basic ${btoa(`bob:${token}`)}`, false],
    ["a known token in hex", Buffer.from(token).toString("hex"), false],
  ])("decides on both reads whether to show a script holding %s", async (_name, value, shown) => {
    const code = `return '${value}'`;
    const { result, activity } = read([{ code }]);
    expect((await result())?.code).toBe(shown ? code : null);
    expect(await activity()).toBe(shown ? code : null);
  });
  it("shows the runs without the script when a store hangs past the shared limit", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const { result, credentials, store } = read([{}]);
    credentials.mockResolvedValue([item("login"), item("command")]);
    store.load.mockImplementation(
      (_ref: string, context: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          context.signal?.addEventListener("abort", () => reject(context.signal?.reason));
        }),
    );
    const reading = result();
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
    limit.abort(new DOMException("too slow", "TimeoutError"));
    expect(await reading).toMatchObject({ code: null, replay: { replied: false } });
    expect(timeout.mock.calls).toEqual([[5_000]]);
    timeout.mockRestore();
  });
  it("stops asking an unreachable store after its first outage", async () => {
    const { result, credentials, store } = read([{}]);
    credentials.mockResolvedValue(Array.from({ length: 100 }, () => item("login")));
    store.load.mockRejectedValue(new SecretStoreUnavailableError());
    expect((await result())?.code).toBeNull();
    // Only the first batch of each of the two readers.
    expect(store.load.mock.calls.length).toBeLessThanOrEqual(2 * VAULT_UNLOCK_CONCURRENCY);
  });
  it("withholds the script on both reads while the vault can't be checked", async () => {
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
  });
  it.each([
    ["command", "return 'k-1234'", "k-1234"],
    ["card", "return '4242 4242 4242 4242'", card("4242424242424242")],
    ["bearer", "return 'k-1234'", "k-1234"],
  ])("withholds a saved %s value", async (type, code, value) => {
    for (const source of [code, "return 1"]) {
      const { result, credentials, store } = read([{ code: source }]);
      credentials.mockResolvedValue([item(type)]);
      store.load.mockResolvedValue(value);
      expect((await result())?.code).toBe(source === code ? null : source);
    }
  });
  it.each([
    ["contact", '{"country":"inbox"}'],
    ["card", card("4242424242424242", "200")],
    ["login", login({ hidden: false, value: "github" })],
    ["login", login({ hidden: true, value: "6400" })],
    ["command", "inbox"],
    ["bearer", "inbox"],
  ])("shows a script beside a short or visible %s value: %s", async (type, value) => {
    const code =
      "return tools.call({ name: 'inbox', arguments: { from: 'github', max: 200, ms: 6400 } })";
    const { result, activity, credentials, store } = read([{ code }]);
    credentials.mockResolvedValue([item(type)]);
    store.load.mockResolvedValue(value);
    expect((await result())?.code).toBe(code);
    expect(await activity()).toBe(code);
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
  const holds = (code: string, value: string) => secretFinder([value])({ code });

  // One long enough to be found by its letters and digits, and one with too few of them.
  describe.each(['Hunter"2\\day', 'W"7q\\!4z'])("%s", (secret) => {
    const middle = secret.indexOf("\\");
    const quoted = JSON.stringify(secret);
    it.each([
      ["double quotes", quoted],
      ["single quotes", `'${secret.replaceAll("\\", "\\\\")}'`],
      ["escaped punctuation", `'${secret.replace(/[^\w]/g, "\\$&")}'`],
      [
        "joined",
        `${JSON.stringify(secret.slice(0, middle))} + ${JSON.stringify(secret.slice(middle))}`,
      ],
      [
        "character codes",
        `"${[...secret].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("")}"`,
      ],
      [
        "code points",
        `"${[...secret].map((c) => `\\u{${c.charCodeAt(0).toString(16)}}`).join("")}"`,
      ],
      ["in a URL", `"https://example.test/?p=${encodeURIComponent(secret)}&x=1"`],
      ["base64 beside a name", `"Basic ${Buffer.from(`bob:${secret}`).toString("base64")}"`],
      ["hex", `"${Buffer.from(secret).toString("hex")}"`],
      ["a hex number", `0x${Buffer.from(secret).toString("hex")}n`],
    ])("%s", (_name, text) => {
      expect(holds(`return ${text};`, secret)).toBe(true);
    });
  });

  it("finds a longer value in a list or template by its letters and digits", () => {
    expect(holds(`['Hunter"', '2\\\\day'].join("")`, 'Hunter"2\\day')).toBe(true);
    expect(holds(`\`Hunt\${''}er"2\\\\day\``, 'Hunter"2\\day')).toBe(true);
  });

  it("leaves other scripts, and finds a short value as written", () => {
    expect(holds('return tools.call({ name: "inbox" });', 'W"7q\\!4z')).toBe(false);
    expect(holds("return 'p' + 4;", "p4")).toBe(false);
    expect(holds("return 'p4';", "p4")).toBe(true);
  });
});
