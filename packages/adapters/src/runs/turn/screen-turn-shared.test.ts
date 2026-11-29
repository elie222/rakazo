/**
 * Side panel lab: soft yield. A person using a shared screen makes the bot's next screen action
 * wait until they pause; the server's clock alone ends the wait.
 */
import { SHARED_CONTROL_ACTIVE_MS } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { screenControlOf } from "../tools/run-tools-computer.js";
import type { ScreenTurn } from "./screen-turn.js";
import {
  awaitScreenTurn,
  PERSON_HANDED_BACK,
  PERSON_HAS_CONTROL,
  PERSON_STILL_USING,
  SCREEN_WAIT_MS,
  SHARED_SCREEN_WAIT_MS,
} from "./screen-turn.js";

const BOT = "bot-1";

/**
 * A computer row as the server keeps it, with a clock that moves only when the bot's gate sleeps.
 * `inputAt` are the moments the person's panel reported input; each report pushes the active
 * window SHARED_CONTROL_ACTIVE_MS ahead and the first of a spell moves the fence, as
 * reportComputerActivity does.
 */
function sharedScreen(inputAt: number[], mode: "shared" | "exclusive" = "shared") {
  let at = 0;
  const row = {
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlBotId: BOT,
    controlFence: 1,
    controlMode: mode,
    controlActiveUntil: null as Date | null,
  };
  const reported = new Set<number>();
  const catchUp = () => {
    for (const time of inputAt) {
      if (time > at || reported.has(time)) continue;
      reported.add(time);
      const quiet = !row.controlActiveUntil || row.controlActiveUntil.getTime() <= time;
      if (mode === "shared") {
        if (quiet) row.controlFence += 1;
        row.controlActiveUntil = new Date(time + SHARED_CONTROL_ACTIVE_MS);
      }
    }
  };
  return {
    row,
    readControl: async () => {
      catchUp();
      return screenControlOf(row, BOT, new Date(at));
    },
    sleep: async (ms: number) => {
      at += ms;
    },
    now: () => at,
    at: () => at,
  };
}

const turn = (fence = 1): ScreenTurn => ({ controlFence: fence, mustLook: false });

describe("screenControlOf", () => {
  const base = {
    controlHolder: "user",
    controlLeaseId: "lease-1",
    controlBotId: BOT,
    controlFence: 3,
  };
  const now = new Date(10_000);

  it("holds exclusive control until it is handed back, whatever the input clock says", () => {
    expect(screenControlOf({ ...base, controlMode: "exclusive" }, BOT, now)).toEqual({
      held: true,
      fence: 3,
    });
    // A row from before the column existed reads as exclusive.
    expect(screenControlOf(base, BOT, now).held).toBe(true);
  });

  it("holds shared control only while the person's last input is fresh", () => {
    const active = { ...base, controlMode: "shared", controlActiveUntil: new Date(12_000) };
    expect(screenControlOf(active, BOT, now)).toEqual({ held: true, fence: 3, yielding: true });
    const lapsed = { ...active, controlActiveUntil: new Date(10_000) };
    expect(screenControlOf(lapsed, BOT, now)).toEqual({ held: false, fence: 3 });
    // A closed tab, a dropped network or a sleeping laptop leaves a lease that was never active.
    const silent = { ...active, controlActiveUntil: null };
    expect(screenControlOf(silent, BOT, now)).toEqual({ held: false, fence: 3 });
  });

  it("is not held for another bot's screen or without a lease", () => {
    const active = { ...base, controlMode: "shared", controlActiveUntil: new Date(12_000) };
    expect(screenControlOf(active, "bot-2", now).held).toBe(false);
    expect(screenControlOf({ ...active, controlLeaseId: null }, BOT, now).held).toBe(false);
  });
});

describe("soft yield", () => {
  it("waits while the person's input is under 3 s old, then resumes by itself (repro)", async () => {
    // The person clicks and types at 0 s, 0.5 s, 1 s, 1.5 s and 2 s; the bot wants to act at 0.5 s.
    const screen = sharedScreen([0, 500, 1_000, 1_500, 2_000]);
    await screen.sleep(500);
    const onYield = vi.fn();
    const look = await awaitScreenTurn({
      turn: turn(),
      look: true,
      readControl: screen.readControl,
      sleep: screen.sleep,
      now: screen.now,
      onYield,
    });
    // The bot looks once the window after the last input (2 s + 3 s) has passed, not before.
    expect(look).toBeUndefined();
    expect(screen.at()).toBeGreaterThanOrEqual(2_000 + SHARED_CONTROL_ACTIVE_MS);
    expect(screen.at()).toBeLessThan(2_000 + SHARED_CONTROL_ACTIVE_MS + 1_000);
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("refuses a blind action after the person used the screen, so the bot looks first", async () => {
    const screen = sharedScreen([0]);
    const t = turn();
    const act = await awaitScreenTurn({
      turn: t,
      look: false,
      readControl: screen.readControl,
      sleep: screen.sleep,
      now: screen.now,
    });
    expect(act).toBe(PERSON_HANDED_BACK);
    expect(t.mustLook).toBe(true);
  });

  it("does not wait at all on a shared screen the person is not using", async () => {
    const screen = sharedScreen([]);
    const onYield = vi.fn();
    const act = await awaitScreenTurn({
      turn: turn(),
      look: false,
      readControl: screen.readControl,
      sleep: screen.sleep,
      now: screen.now,
      onYield,
    });
    expect(act).toBeUndefined();
    expect(screen.at()).toBe(0);
    expect(onYield).not.toHaveBeenCalled();
  });

  it("is bounded: a person busy for over a minute gets the bot an explanation, not a hang", async () => {
    const busy = Array.from({ length: 100 }, (_, i) => i * 1_000);
    const screen = sharedScreen(busy);
    const act = await awaitScreenTurn({
      turn: turn(),
      look: true,
      readControl: screen.readControl,
      sleep: screen.sleep,
      now: screen.now,
    });
    expect(act).toBe(PERSON_STILL_USING);
    expect(screen.at()).toBe(SHARED_SCREEN_WAIT_MS);
  });

  it("is abortable: cancelling the run ends the wait at once", async () => {
    const screen = sharedScreen(Array.from({ length: 100 }, (_, i) => i * 1_000));
    const controller = new AbortController();
    let sleeps = 0;
    const waiting = awaitScreenTurn({
      turn: turn(),
      look: true,
      readControl: screen.readControl,
      sleep: async (ms) => {
        sleeps += 1;
        if (sleeps === 3) controller.abort(new Error("run cancelled"));
        controller.signal.throwIfAborted();
        await screen.sleep(ms);
      },
      now: screen.now,
    });
    await expect(waiting).rejects.toThrow("run cancelled");
    expect(screen.at()).toBeLessThan(5_000);
  });

  it("leaves exclusive control (Take control, a bot's request for help) as it was", async () => {
    const screen = sharedScreen([], "exclusive");
    const onYield = vi.fn();
    const act = await awaitScreenTurn({
      turn: turn(),
      look: true,
      readControl: screen.readControl,
      sleep: screen.sleep,
      now: screen.now,
      onYield,
    });
    expect(act).toBe(PERSON_HAS_CONTROL);
    expect(screen.at()).toBe(SCREEN_WAIT_MS);
    expect(onYield).not.toHaveBeenCalled();
  });

  it("a bot's request for help mid-yield switches to the exclusive wait and wins", async () => {
    const screen = sharedScreen([0]);
    const onYield = vi.fn();
    const waiting = awaitScreenTurn({
      turn: turn(),
      look: true,
      readControl: async () => {
        const control = await screen.readControl();
        // At 1 s the person takes exclusive control from the bot's request card.
        if (screen.at() >= 1_000) screen.row.controlMode = "exclusive";
        return control;
      },
      sleep: screen.sleep,
      now: screen.now,
      onYield,
    });
    expect(await waiting).toBe(PERSON_HAS_CONTROL);
    expect(screen.at()).toBe(SCREEN_WAIT_MS);
  });
});
