import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { prepareRoutineScript, readRoutineScript } from "./routine-script.js";
import { secretFinder, visibleCodeModeActivity } from "./script-source.js";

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
  const vault = vi.fn().mockResolvedValue([]);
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
    vaultCredential: { findMany: vault },
    $queryRaw: async () =>
      Object.entries(usage).map(([id, [calls, measured, tokens]]) => ({
        id,
        total: calls === measured ? tokens : null,
      })),
  } as unknown as PrismaClient;
  return {
    vault,
    findMany,
    findFirst,
    message,
    result: () => readRoutineScript(prisma, owner, routine),
    activity: async () => {
      message.mockResolvedValueOnce({ runId: "run-0" });
      findFirst.mockResolvedValueOnce({ task: { codeModeActivity: JSON.stringify([entry]) } });
      return (await visibleCodeModeActivity(prisma, owner, "message", "thread"))[0]?.source;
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
  const token = `ghp_${"a1B2".repeat(10)}`;
  it.each([
    ["nothing secret", "inbox", true],
    ["a Google Sheet ID", "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms", true],
    ["a Notion ID", "1429989fe8ac4effbc8f57f56486db54", true],
    ["a known token", token, false],
    ["a known token joined from pieces", token.replace("p_", "' + 'p_"), false],
    ["an escaped known token", token.replace("g", "\\x67"), false],
    ["a known token in a Basic header", `Basic ${btoa(`bob:${token}`)}`, false],
    ["a known token in hex", Buffer.from(token).toString("hex"), false],
  ])("decides on both reads whether to show a script holding %s", async (_name, value, shown) => {
    const code = `return '${value}'`;
    const { result, activity, vault } = read([{ code }]);
    expect((await result())?.code).toBe(shown ? code : null);
    expect(await activity()).toBe(shown ? code : null);
    expect(vault).not.toHaveBeenCalled();
  });
  it("shows nothing with Code Mode off", async () => {
    const { findMany, result } = read([{}]);
    vi.stubEnv("CODE_MODE_DENO", "");
    expect(await result()).toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("a script holding a value its run hides", () => {
  it.each([
    ["return 'p+4 word'", false],
    ["return 'p+4' + ' word'", false],
    ["return 1", true],
  ])("is neither saved nor replayed: %s", async (code, kept) => {
    vi.stubEnv("CODE_MODE_DENO", process.execPath);
    vi.stubEnv("CODE_MODE_BOT_IDS", "");
    const state: Pick<RunContext["state"], "routineScript"> = {};
    let saved: string | undefined;
    const ctx = {
      run: {
        ...owner,
        id: "run",
        trigger: "routine",
        botId: "bot",
        threadId: "thread",
        routineId: "routine",
        clientNonce: "routine-timer:routine:2026-01-01T08:00:00.000Z",
      },
      fence: 1,
      source: {},
      thread: { historyCompactionGeneration: 0 },
      bot: { instructions: "" },
      secrets: [] as string[],
      state,
      deps: {
        prisma: {
          run: {
            findFirst: async () => ({
              status: "completed",
              task: { routineScript: saved, routineScriptInfo: null },
            }),
          },
        },
      },
    };
    const prepare = () =>
      prepareRoutineScript(
        ctx as unknown as RunContext,
        { model: {}, tools: [] } as unknown as AgentRunRequest,
        "daily",
      );
    (await prepare())?.save(code);
    saved = state.routineScript?.source;
    expect((await prepare())?.code).toBe(code);
    // The value was put into the vault after the script was saved.
    ctx.secrets = ["p+4 word"];
    expect((await prepare())?.code).toBe(kept ? code : undefined);
    delete state.routineScript;
    (await prepare())?.save(code);
    expect(Boolean(state.routineScript)).toBe(kept);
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
