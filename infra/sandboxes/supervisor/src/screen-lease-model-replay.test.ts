import { screenLeaseId } from "@rakazo/core/node/screen-lease";
import { describe, expect, it, vi } from "vitest";
import type { ScreenAssignment } from "./supervisor-logic.js";
import {
  completeReleasedScreen,
  completeWarmReleasedScreen,
  currentComputerScreens,
  nextScreenIndex,
  releaseAssignedScreen,
  retryFailedScreenTeardown,
  screenReleaseStopCommand,
  teardownReleasedScreen,
} from "./supervisor-logic.js";

/**
 * Replays the concurrency traces verified by scripts/formal-models/screen-lease.tla against the
 * real screen-lease fencing and supervisor slot-allocation logic.
 */
describe("screen-lease TLA-ts trace replays", () => {
  it("refuses delayed control/claim from an older lease after takeover (skip-take-fence-guard trace)", () => {
    const assigned = new Map<string, ScreenAssignment>();
    const run1 = screenLeaseId("run-1", 1);
    const run2 = screenLeaseId("run-2", 2);

    expect(nextScreenIndex(assigned, "writer", run1, 2)).toBe(0);
    expect(nextScreenIndex(assigned, "writer", run2, 2)).toBe(0);
    expect(assigned.get("writer")?.leaseId).toBe(run2);

    // Delayed claim/control from run-1 must be refused and leave run-2 in control.
    expect(() => nextScreenIndex(assigned, "writer", run1, 2)).toThrow(
      /owned by a newer execution/,
    );
    expect(assigned.get("writer")?.leaseId).toBe(run2);
  });

  it("refuses delayed release and never kills the newer owner's browser (skip-release-fence-guard & kill-on-rejected-release traces)", () => {
    const assigned = new Map<string, ScreenAssignment>();
    const run1 = screenLeaseId("run-1", 1);
    const run2 = screenLeaseId("run-2", 2);

    expect(nextScreenIndex(assigned, "writer", run1, 2)).toBe(0);
    expect(nextScreenIndex(assigned, "writer", run2, 2)).toBe(0);

    // Delayed DELETE /screen (even with cancelRunWork) from run-1 is rejected.
    const releasedIndex = releaseAssignedScreen(assigned, "writer", run1);
    expect(releasedIndex).toBeUndefined();
    expect(assigned.get("writer")?.releasing).toBeUndefined();

    // With a live registry, a rejected cancel must emit no browser-kill command.
    expect(
      screenReleaseStopCommand(releasedIndex, {
        hasRegistry: true,
        cancelRunWork: true,
        screenId: "writer",
      }),
    ).toBe("");
  });

  it("retains the fence across warm release so delayed work from an older lease cannot hijack or kill the warm browser (drop-fence-on-warm-release trace)", async () => {
    const assigned = new Map<string, ScreenAssignment>();
    const run1 = screenLeaseId("run-1", 1);
    const run2 = screenLeaseId("run-2", 2);
    const run3 = screenLeaseId("run-3", 3);

    expect(nextScreenIndex(assigned, "writer", run1, 2)).toBe(0);
    expect(nextScreenIndex(assigned, "writer", run2, 2)).toBe(0);

    // Run 2 releases warm: browser stays warm, fence run-2:2 stays on the slot.
    const index = releaseAssignedScreen(assigned, "writer", run2);
    expect(index).toBe(0);
    await teardownReleasedScreen(assigned, "writer", 0, async () => ({ code: 0, stderr: "" }), {
      retainBrowser: true,
    });

    const warmSlot = assigned.get("writer");
    expect(warmSlot?.releasing).toBeUndefined();
    expect(warmSlot?.idleAt).toBeTypeOf("number");
    expect(warmSlot?.leaseId).toBe(run2);

    // Delayed claim or release from run-1 is still rejected against the warm slot.
    expect(() => nextScreenIndex(assigned, "writer", run1, 2)).toThrow(
      /owned by a newer execution/,
    );
    expect(releaseAssignedScreen(assigned, "writer", run1)).toBeUndefined();

    // A newer execution (run-3:3) can reclaim the warm slot cleanly.
    expect(nextScreenIndex(assigned, "writer", run3, 2)).toBe(0);
    expect(assigned.get("writer")?.leaseId).toBe(run3);
    expect(assigned.get("writer")?.idleAt).toBeUndefined();
  });

  it("recovers a wedged releasing slot only for a newer lease after teardown fails (skip-failed-teardown-retry trace)", async () => {
    const assigned = new Map<string, ScreenAssignment>();
    const run1 = screenLeaseId("run-1", 1);
    const run2 = screenLeaseId("run-2", 2);
    const run3 = screenLeaseId("run-3", 3);

    expect(nextScreenIndex(assigned, "writer", run2, 2)).toBe(0);
    expect(releaseAssignedScreen(assigned, "writer", run2)).toBe(0);

    // Teardown fails, leaving the slot wedged in releasing=true.
    await expect(
      teardownReleasedScreen(assigned, "writer", 0, async () => ({
        code: 1,
        stderr: "stop failed",
      })),
    ).rejects.toThrow("stop failed");
    expect(assigned.get("writer")?.releasing).toBe(true);

    // Older lease cannot retry teardown or take over the wedged slot.
    const stop = vi.fn(async () => ({ code: 0, stderr: "" }));
    await expect(retryFailedScreenTeardown(assigned, "writer", run1, stop)).rejects.toThrow(
      /owned by a newer execution/,
    );
    expect(stop).not.toHaveBeenCalled();

    // Newer lease retries failed teardown, clears the wedged slot, and allocates cleanly.
    await retryFailedScreenTeardown(assigned, "writer", run3, stop);
    expect(stop).toHaveBeenCalledWith(0);
    expect(assigned.has("writer")).toBe(false);
    expect(nextScreenIndex(assigned, "writer", run3, 2)).toBe(0);
    expect(assigned.get("writer")?.leaseId).toBe(run3);
  });

  it("ignores stale release completions after reassignment and clears stale registries on boot change", () => {
    const registry = new Map<string, Map<string, ScreenAssignment>>();
    const boots = new Map<string, string>();
    const assigned = new Map<string, ScreenAssignment>();
    registry.set("computer-1", assigned);
    boots.set("computer-1", "boot-1");

    const run1 = screenLeaseId("run-1", 1);
    const run2 = screenLeaseId("run-2", 2);
    expect(nextScreenIndex(assigned, "writer", run1, 2)).toBe(0);
    expect(releaseAssignedScreen(assigned, "writer", run1)).toBe(0);
    completeWarmReleasedScreen(assigned, "writer", 0, 100);
    expect(nextScreenIndex(assigned, "writer", run2, 2)).toBe(0);

    // A stale completion for index 0 must not delete the active (non-releasing) slot.
    completeReleasedScreen(assigned, "writer", 0);
    expect(assigned.get("writer")?.leaseId).toBe(run2);

    // A container/supervisor restart invalidates the old boot registry and allows orphan cancel.
    expect(currentComputerScreens(registry, boots, "computer-1", "boot-2")).toBeUndefined();
    expect(
      screenReleaseStopCommand(undefined, {
        hasRegistry: false,
        cancelRunWork: true,
        screenId: "writer",
      }),
    ).toContain("Browser.close");
  });
});
