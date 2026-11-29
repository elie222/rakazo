/**
 * Side panel lab: computer_act and browser_act on a shared screen back off within one action. A
 * multi-action call re-reads the screen's control before each action that can click or type and
 * stops the rest once the person is back. Without a shared lease (lab off) the batch goes to the
 * computer in one call, exactly as before.
 */
import type { AdapterContext, ComputerAction, ComputerRef } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { FakeBrowserProvider } from "../../browser/fake-browser.js";
import { PERSON_STARTED_USING } from "../turn/screen-steps.js";
import { computerTools, pageBrowserTool } from "./run-tools-computer.js";

const computer: ComputerRef = { id: "c1", botId: "b1", kind: "fake", providerRef: "c1" };
const context: AdapterContext = {
  operationId: "1",
  traceId: "1",
  spaceId: "space",
  userId: "u",
  signal: new AbortController().signal,
};

type Mode = "shared" | "exclusive" | null;

/**
 * The computer row as each read finds it. `activeFromRead` is the read from which the person's
 * input keeps the shared lease active; before it they hold the panel open without using it.
 */
function screenRow(mode: Mode, activeFromRead = Number.POSITIVE_INFINITY) {
  let reads = 0;
  const findUnique = vi.fn(async () => {
    reads += 1;
    const active = reads >= activeFromRead;
    return {
      controlHolder: mode ? "user" : "bot",
      controlLeaseId: mode ? "lease-1" : null,
      controlBotId: mode ? "b1" : null,
      controlFence: active ? 2 : 1,
      controlMode: mode,
      controlActiveUntil: active ? new Date(Date.now() + 3_000) : null,
    };
  });
  return findUnique;
}

function runContext(findUnique: ReturnType<typeof screenRow>, extra: Record<string, unknown> = {}) {
  return {
    deps: {
      prisma: { taughtSkill: { findFirst: async () => null }, computer: { findUnique } },
      events: { append: async () => undefined },
      ...extra,
    },
    run: { spaceId: "space", botId: "b1", userId: "u" },
    runId: "r1",
    thread: { id: "t1" },
    bot: { id: "b1", name: "Bot" },
    context,
    computer: {
      heldForTakeover: false,
      stored: { id: "c1" },
      graphicalToolsAllowed: false,
      mode: "private",
      checkpoint: { markDirty: () => {} },
      get: async () => computer,
    },
    tools: { disabled: new Set<string>() },
    secrets: new Set<string>(),
    state: {
      screen: {
        unchangedVisualStreak: { count: 0 },
        turn: { controlFence: undefined as number | undefined, mustLook: false },
      },
    },
  };
}

const keys = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ kind: "key", key: String.fromCharCode(97 + i) }));

async function computerAct(mode: Mode, activeFromRead?: number) {
  const findUnique = screenRow(mode, activeFromRead);
  const act = vi.fn(async (_c: ComputerRef, request: { actions: ComputerAction[] }) => ({
    completed: request.actions.length,
  }));
  const ctx = runContext(findUnique, { sandbox: { act } });
  const call = {
    name: "computer_act",
    args: { actions: keys(5), observe: false },
    finish: async (result: unknown) => result,
  };
  const result = await computerTools.computer_act!(ctx as never, call as never);
  return { result, act, ctx, findUnique };
}

describe("computer_act on a shared screen", () => {
  it("stops before the next key once the person types in the panel", async () => {
    // Read 1 is the entry gate (panel open, idle); read 2 is before the second key: person active.
    const { result, act, ctx } = await computerAct("shared", 2);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![1].actions).toHaveLength(1);
    expect(result).toEqual({ error: PERSON_STARTED_USING(4), completed: 1 });
    // The bot looks before it acts again.
    expect(ctx.state.screen.turn.mustLook).toBe(true);
  });

  it("runs the whole batch one action at a time while the person stays away", async () => {
    const { result, act } = await computerAct("shared");
    expect(act).toHaveBeenCalledTimes(5);
    expect(result).toEqual({ ok: true, completed: 5 });
  });

  it("lab off: no shared lease, one call with the whole batch and one control read", async () => {
    const { result, act, findUnique } = await computerAct(null);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![1].actions).toHaveLength(5);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, completed: 5 });
  });
});

describe("browser_act on a shared screen", () => {
  const url = "https://example.test/form";
  async function browserAct(mode: Mode, activeFromRead?: number) {
    const html = `<!doctype html><html><head><title>Form</title></head><body>
      <input aria-label="A" /><input aria-label="B" /><input aria-label="C" /></body></html>`;
    const browser = new FakeBrowserProvider({ pages: { [url]: { title: "Form", html } } });
    await browser.navigate(computer, { url }, context);
    const snap = await browser.snapshot(computer, {}, context);
    const refs = (snap.elements ?? []).filter((e) => e.role === "textbox").map((e) => e.ref);
    const act = vi.spyOn(browser, "act");
    const findUnique = screenRow(mode, activeFromRead);
    const ctx = { ...runContext(findUnique), providers: { browser } };
    const call = {
      name: "browser_act",
      args: { actions: refs.map((ref) => ({ kind: "fill", ref, text: "x" })) },
      finish: async (result: unknown) => result,
    };
    const result = await pageBrowserTool(ctx as never, call as never);
    return { result: JSON.stringify(result), act, refs };
  }

  it("stops before the next fill once the person is back", async () => {
    const { result, act, refs } = await browserAct("shared", 2);
    expect(refs).toHaveLength(3);
    expect(act).toHaveBeenCalledTimes(1);
    expect(result).toContain("remaining 2 actions were not performed");
  });

  it("lab off: one page call for the whole batch", async () => {
    const { act } = await browserAct(null);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![1].actions).toHaveLength(3);
  });
});
