import { RunStatus } from "@rakazo/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_RUN_STATUSES,
  assertTransition,
  canRetryRun,
  canTransition,
  helperCardState,
  isActive,
  isBackgroundRunTrigger,
  isConversationalRun,
  isRunWaitingOnUser,
  isRunWorking,
  isTerminal,
  messageBypassesTakeoverWait,
  messageSteersRun,
  QUEUE_HOLDING_RUN_STATUSES,
  runStatusSources,
  STOPPED_HELPER_RESULT,
  takesUntargetedTextAnswer,
  WAITING_ON_USER_RUN_STATUSES,
  WORKING_RUN_STATUSES,
  workingRoutineName,
} from "./run-state.js";

describe("run state machine", () => {
  it("keeps paused cards active without holding admission, while takeover still holds it", () => {
    expect(isActive("waiting_input")).toBe(true);
    expect(QUEUE_HOLDING_RUN_STATUSES).toEqual(["queued", "leased", "running", "waiting_takeover"]);
  });

  it("lets a takeover wait hold only a message it takes as steering", () => {
    const bypasses = messageBypassesTakeoverWait;
    expect(bypasses({ status: "waiting_takeover", trigger: "user" })).toBe(false);
    expect(bypasses({ status: "waiting_takeover", trigger: "user" }, false)).toBe(true);
    expect(bypasses({ status: "waiting_takeover", trigger: "routine" })).toBe(true);
    expect(bypasses({ status: "waiting_takeover", trigger: "bot_message" })).toBe(true);
    expect(bypasses({ status: "running", trigger: "routine" })).toBe(false);
  });

  it("isolates messaging steering by chat while preserving other triggers", () => {
    expect(messageSteersRun("messaging", "messaging")).toBe(true);
    expect(messageSteersRun("messaging", "messaging", "group-1", "group-1")).toBe(true);
    expect(messageSteersRun("messaging", "messaging", "group-1")).toBe(false);
    expect(messageSteersRun("messaging", "messaging", undefined, "group-1")).toBe(false);
    expect(messageSteersRun("messaging", "messaging", "group-1", "group-2")).toBe(false);
    expect(messageSteersRun("messaging", "user")).toBe(false);
    expect(messageSteersRun("user", "messaging", undefined, "group-1")).toBe(true);
    expect(messageSteersRun("webhook", "messaging")).toBe(false);
    expect(messageSteersRun("user", "routine")).toBe(false);
  });

  it("splits active runs into working and waiting on the user", () => {
    expect(WORKING_RUN_STATUSES.filter((status) => isRunWaitingOnUser(status))).toEqual([]);
    expect([...WORKING_RUN_STATUSES, ...WAITING_ON_USER_RUN_STATUSES].sort()).toEqual(
      [...ACTIVE_RUN_STATUSES].sort(),
    );
    // A card waiting on the user is not the bot working.
    expect(isRunWorking("waiting_input")).toBe(false);
    expect(isRunWorking("waiting_takeover")).toBe(false);
    expect(isRunWaitingOnUser("waiting_takeover")).toBe(true);
    expect(isRunWorking("running")).toBe(true);
    expect(isRunWorking("idle")).toBe(false);
    expect(isRunWorking(undefined)).toBe(false);
  });

  it("names the routine only when it is the one run in progress for one bot", () => {
    const routine = {
      status: "running",
      botId: "bot-1",
      trigger: "routine",
      routineName: "Weekly sample report",
    };
    const waiting = { ...routine, status: "queued", routineName: "Hourly sample sync" };
    const waitingReply = { status: "queued", botId: "bot-1", trigger: "user" };
    expect(workingRoutineName([routine])).toBe("Weekly sample report");
    expect(workingRoutineName([waiting, routine, waitingReply])).toBe("Weekly sample report");
    expect(workingRoutineName([{ ...waitingReply, status: "waiting_input" }, routine])).toBe(
      "Weekly sample report",
    );
    expect(workingRoutineName([routine, { ...waitingReply, botId: "bot-2" }])).toBeUndefined();
    expect(
      workingRoutineName([routine, { ...waitingReply, botId: "bot-2", status: "leased" }]),
    ).toBeUndefined();
    expect(
      workingRoutineName([routine, { ...waitingReply, botId: "bot-2", status: "waiting_input" }]),
    ).toBe("Weekly sample report");
    expect(workingRoutineName([waiting])).toBeUndefined();
    expect(workingRoutineName([{ ...waiting, status: "leased" }])).toBeUndefined();
    expect(workingRoutineName([routine, { ...waiting, status: "running" }])).toBeUndefined();
    expect(
      workingRoutineName([{ status: "running", botId: "bot-1", trigger: "user" }, routine]),
    ).toBeUndefined();
    expect(workingRoutineName([{ ...routine, status: "completed" }])).toBeUndefined();
    expect(workingRoutineName([{ ...routine, routineName: null }])).toBeUndefined();
    expect(workingRoutineName([{ ...routine, routineName: "  " }])).toBeUndefined();
    expect(workingRoutineName([])).toBeUndefined();
  });

  it("allows takeover resume onto a lease", () => {
    expect(canTransition("waiting_takeover", "leased")).toBe(true);
    expect(canTransition("waiting_takeover", "running")).toBe(false);
  });

  it("allows an interrupted running attempt to return to the queue", () => {
    expect(canTransition("running", "queued")).toBe(true);
  });

  it("withholds user steering from routine, webhook, creation intro, and peer wake turns", () => {
    expect(isConversationalRun("user")).toBe(true);
    expect(isConversationalRun("follow_up")).toBe(true);
    expect(isConversationalRun("messaging")).toBe(true);
    expect(isConversationalRun("routine")).toBe(false);
    expect(isConversationalRun("webhook")).toBe(false);
    expect(isConversationalRun("created")).toBe(false);
    expect(isConversationalRun("tickets")).toBe(false);
    expect(isConversationalRun("bot_message")).toBe(false);
  });

  it("lets conversational turns, creation intros, and delegated bot tasks take untargeted text answers, not background runs", () => {
    expect(takesUntargetedTextAnswer("user")).toBe(true);
    expect(takesUntargetedTextAnswer("follow_up")).toBe(true);
    expect(takesUntargetedTextAnswer("messaging")).toBe(true);
    expect(takesUntargetedTextAnswer("created")).toBe(true);
    expect(takesUntargetedTextAnswer("bot_message")).toBe(true);
    expect(takesUntargetedTextAnswer("routine")).toBe(false);
    expect(takesUntargetedTextAnswer("webhook")).toBe(false);
    expect(takesUntargetedTextAnswer("tickets")).toBe(false);
    expect(takesUntargetedTextAnswer("helper")).toBe(false);
  });

  it("marks ticket runs as background work that stays out of the chat", () => {
    expect(isBackgroundRunTrigger("tickets")).toBe(true);
    expect(isBackgroundRunTrigger("reaction")).toBe(false);
    expect(isBackgroundRunTrigger("user")).toBe(false);
    expect(isBackgroundRunTrigger("routine")).toBe(false);
    expect(isBackgroundRunTrigger(null)).toBe(false);
  });

  it("lets every active run, and no finished one, be cancelled", () => {
    expect(runStatusSources("cancelled").in).toEqual([...ACTIVE_RUN_STATUSES]);
  });

  it("rejects rewriting a completed run", () => {
    expect(() => assertTransition("completed", "running")).toThrow(/illegal/i);
  });

  it("never leaves a terminal state except failed retry", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("completed" as const, "cancelled" as const),
        fc.constantFrom(
          "queued" as const,
          "leased" as const,
          "running" as const,
          "waiting_input" as const,
          "completed" as const,
        ),
        (from, to) => {
          expect(canTransition(from, to)).toBe(false);
        },
      ),
    );
  });

  it("leaves a finished state on no walk of allowed transitions, except a failed run retrying", () => {
    const status = fc.constantFrom(...RunStatus.options);
    fc.assert(
      fc.property(status, fc.array(status, { maxLength: 40 }), (start, attempts) => {
        let current = start;
        for (const to of attempts) {
          if (!canTransition(current, to)) continue;
          if (isTerminal(current)) expect([current, to]).toEqual(["failed", "queued"]);
          current = to;
        }
      }),
      { seed: 42, numRuns: 200 },
    );
  });
});

describe("canRetryRun", () => {
  const failed = { status: "failed", trigger: "user", userId: "u1", retryable: true };

  it("lets the sender retry a failed reply to a typed message", () => {
    expect(canRetryRun(failed, "u1")).toBe(true);
  });

  it("refuses other runs, other people, and no one", () => {
    expect(canRetryRun({ ...failed, status: "completed" }, "u1")).toBe(false);
    expect(canRetryRun({ ...failed, trigger: "routine" }, "u1")).toBe(false);
    expect(canRetryRun(failed, "u2")).toBe(false);
    expect(canRetryRun({ status: "failed", trigger: "user" }, "u1")).toBe(false);
    expect(canRetryRun(failed, undefined)).toBe(false);
    expect(canRetryRun(null, "u1")).toBe(false);
  });
});

describe("helperCardState", () => {
  it("reads a stopped helper as neither failed nor showing its result", () => {
    expect(helperCardState({ status: "failed", result: STOPPED_HELPER_RESULT })).toEqual({
      stopped: true,
      failed: false,
      body: "",
    });
    expect(helperCardState({ status: "failed", result: "no access" })).toEqual({
      stopped: false,
      failed: true,
      body: "no access",
    });
    expect(helperCardState({ status: "running", progress: "reading" })).toEqual({
      stopped: false,
      failed: false,
      body: "reading",
    });
  });
});
