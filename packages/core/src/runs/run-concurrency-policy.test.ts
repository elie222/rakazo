import { describe, expect, it } from "vitest";
import { decideRunConcurrency } from "./run-concurrency-policy.js";

describe("decideRunConcurrency", () => {
  it("runs immediately when no run is active", () => {
    expect(
      decideRunConcurrency({
        hasActiveRun: false,
        activeRunHoldsComputer: false,
        needsComputerLease: true,
        kind: "computer_task",
      }),
    ).toEqual({ mode: "run_now", acquireComputerLease: true });
  });

  it("queues work that needs a busy computer lease", () => {
    expect(
      decideRunConcurrency({
        hasActiveRun: true,
        activeRunHoldsComputer: true,
        needsComputerLease: true,
        kind: "computer_task",
        allowConcurrentWithoutComputer: true,
      }),
    ).toEqual({ mode: "queue_for_computer" });
  });

  it("lets non-computer chat replies and routine ticks run concurrently when enabled", () => {
    expect(
      decideRunConcurrency({
        hasActiveRun: true,
        activeRunHoldsComputer: true,
        needsComputerLease: false,
        kind: "chat_reply",
        allowConcurrentWithoutComputer: true,
      }),
    ).toEqual({ mode: "run_now", acquireComputerLease: false });
    expect(
      decideRunConcurrency({
        hasActiveRun: true,
        activeRunHoldsComputer: true,
        needsComputerLease: false,
        kind: "routine_tick",
        allowConcurrentWithoutComputer: true,
      }),
    ).toEqual({ mode: "run_now", acquireComputerLease: false });
  });

  it("steers active run by default and enforces hop limits", () => {
    expect(
      decideRunConcurrency({
        hasActiveRun: true,
        activeRunHoldsComputer: true,
        needsComputerLease: false,
        kind: "chat_reply",
      }),
    ).toEqual({ mode: "steer_active_run" });
    expect(
      decideRunConcurrency({
        hasActiveRun: true,
        activeRunHoldsComputer: false,
        needsComputerLease: false,
        kind: "chat_reply",
        hopCount: 4,
        maxHops: 4,
        allowConcurrentWithoutComputer: true,
      }),
    ).toEqual({ mode: "reject_hop_limit" });
  });
});
