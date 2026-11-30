/**
 * Side panel lab: a multi-action call on a shared screen stops before the next action once the
 * person is back, so the bot backs off within one action, not one call.
 */
import type { BrowserActRequest, BrowserActResult, ComputerAction } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { sharedScreenOf } from "../tools/run-tools-computer.js";
import {
  actBrowserStepwise,
  computerActionChunks,
  PERSON_STARTED_USING,
  runComputerActionsStepwise,
} from "./screen-steps.js";

const click = (x: number): ComputerAction => ({ kind: "pointer", x, y: 1, type: "click" });
const key = (k: string): ComputerAction => ({ kind: "key", key: k });

/** The person shows up once `after` checks have passed. */
function arrivesAfter(after: number) {
  let checks = 0;
  return vi.fn(async () => ++checks > after);
}

describe("computerActionChunks", () => {
  it("keeps a pointer press together with its release", () => {
    const actions: ComputerAction[] = [
      click(1),
      { kind: "pointer", x: 1, y: 1, type: "down" },
      { kind: "pointer", x: 5, y: 5, type: "move" },
      { kind: "pointer", x: 9, y: 9, type: "up" },
      key("a"),
    ];
    expect(computerActionChunks(actions).map((chunk) => chunk.length)).toEqual([1, 3, 1]);
  });
});

describe("runComputerActionsStepwise", () => {
  it("stops before the next action once the person is back", async () => {
    const ran: ComputerAction[][] = [];
    const result = await runComputerActionsStepwise({
      actions: [click(1), key("a"), key("b"), key("c")],
      run: async (chunk) => {
        ran.push(chunk);
        return { completed: chunk.length };
      },
      // Free before the second action, back before the third.
      personArrived: arrivesAfter(1),
    });
    expect(ran).toEqual([[click(1)], [key("a")]]);
    expect(result).toEqual({ completed: 2, stopped: PERSON_STARTED_USING(2) });
  });

  it("runs every action and observes only after the last when the person stays away", async () => {
    const run = vi.fn(async (chunk: ComputerAction[], last: boolean) => ({
      completed: chunk.length,
      ...(last ? { observation: { frameId: "f" } as never } : {}),
    }));
    const personArrived = vi.fn(async () => false);
    const result = await runComputerActionsStepwise({
      actions: [click(1), { kind: "wait", ms: 10 }, key("a")],
      run,
      personArrived,
    });
    expect(result.completed).toBe(3);
    expect(result.observation).toBeDefined();
    expect(run.mock.calls.map(([, last]) => last)).toEqual([false, false, true]);
    // Checked before the key, not before the wait or the first action.
    expect(personArrived).toHaveBeenCalledTimes(1);
  });

  it("never checks inside a held mouse button", async () => {
    const personArrived = vi.fn(async () => true);
    const run = vi.fn(async (chunk: ComputerAction[]) => ({ completed: chunk.length }));
    await runComputerActionsStepwise({
      actions: [
        { kind: "pointer", x: 1, y: 1, type: "down" },
        { kind: "pointer", x: 9, y: 9, type: "up" },
      ],
      run,
      personArrived,
    });
    expect(personArrived).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stays abortable by run cancellation between actions", async () => {
    const controller = new AbortController();
    const run = vi.fn(async (chunk: ComputerAction[]) => {
      controller.abort();
      return { completed: chunk.length };
    });
    await expect(
      runComputerActionsStepwise({
        actions: [key("a"), key("b")],
        run,
        personArrived: async () => false,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("actBrowserStepwise", () => {
  const page = (completed: number, extra: Partial<BrowserActResult> = {}): BrowserActResult => ({
    ok: true,
    completed,
    url: "https://example.test/form",
    title: "Form",
    ...extra,
  });
  const request: BrowserActRequest = {
    actions: [
      { kind: "click", ref: "e1" },
      { kind: "fill", ref: "e2", text: "x" },
      { kind: "fill", ref: "e3", text: "y" },
    ] as BrowserActRequest["actions"],
    downloads: "Downloads",
  };

  it("stops settled before the next step, counting steps across the batch", async () => {
    const act = vi.fn(async (one: BrowserActRequest) => {
      expect(one.actions).toHaveLength(1);
      expect(one.downloads).toBe("Downloads");
      return page(1);
    });
    const result = await actBrowserStepwise({ request, act, personArrived: arrivesAfter(0) });
    expect(act).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      uncertain: false,
      completed: 1,
      url: "https://example.test/form",
      error: PERSON_STARTED_USING(2),
    });
    // Its own note, so the stop never reads as a refused login fill.
    expect(result.note).toContain("person is using the screen");
  });

  it("merges a full run into one result like a single call", async () => {
    let n = 0;
    const act = vi.fn(async () =>
      page(1, n++ === 1 ? { downloads: [{ path: "a.pdf" } as never], note: "Saved a file." } : {}),
    );
    const result = await actBrowserStepwise({ request, act, personArrived: async () => false });
    expect(result).toMatchObject({ ok: true, completed: 3, note: "Saved a file." });
    expect(result.downloads).toHaveLength(1);
  });

  it("stops after a step whose page showed an alert, like one call does", async () => {
    const alert = 'The page showed an alert, now closed: "Saved".';
    let n = 0;
    // A step on its own: the page browser closed the alert and reported success.
    const act = vi.fn(async () => page(1, n++ === 0 ? { note: alert } : {}));
    const result = await actBrowserStepwise({ request, act, personArrived: async () => false });
    // The remaining fills (or an approved purchase click) never run.
    expect(act).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      uncertain: false,
      completed: 1,
      error: `${alert} The remaining steps did not run.`,
    });
  });

  it("an alert on the final step stays a success, as in one call", async () => {
    const alert = 'The page showed an alert, now closed: "Done".';
    let n = 0;
    const act = vi.fn(async () => page(1, n++ === 2 ? { note: alert } : {}));
    const result = await actBrowserStepwise({ request, act, personArrived: async () => false });
    expect(act).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ ok: true, completed: 3, note: alert });
  });

  it("hands back a failed step as the page answered it, with the batch's count", async () => {
    let n = 0;
    const act = vi.fn(async () =>
      n++ === 0 ? page(1) : page(0, { ok: false, uncertain: true, error: "boom" }),
    );
    const result = await actBrowserStepwise({ request, act, personArrived: async () => false });
    expect(act).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: false, uncertain: true, completed: 1, error: "boom" });
  });
});

describe("sharedScreenOf", () => {
  const row = {
    controlHolder: "user",
    controlLeaseId: "lease",
    controlBotId: "bot-1",
    controlFence: 3,
    controlMode: "shared",
    controlActiveUntil: null,
  };
  it("is only a shared lease on this bot's screen", () => {
    expect(sharedScreenOf(row, "bot-1")).toBe(true);
    expect(sharedScreenOf({ ...row, controlMode: "exclusive" }, "bot-1")).toBe(false);
    // Lab off: no mode is ever written, so batches run in one call as before.
    expect(sharedScreenOf({ ...row, controlMode: null }, "bot-1")).toBe(false);
    expect(sharedScreenOf(row, "bot-2")).toBe(false);
    expect(sharedScreenOf({ ...row, controlLeaseId: null }, "bot-1")).toBe(false);
  });
});
