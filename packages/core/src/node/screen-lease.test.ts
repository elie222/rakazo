import { check } from "tla-ts";
import { describe, expect, it } from "vitest";
import { modelFiles } from "./model.test-support.js";
import {
  canReleaseScreenLease,
  canTakeScreenLease,
  parseScreenLeaseId,
  screenLeaseId,
} from "./screen-lease.js";

describe("screenLeaseId", () => {
  it("puts the fence after the run id, including boot ids that contain a colon", () => {
    expect(screenLeaseId("run-1", 8)).toBe("run-1:8");
    expect(screenLeaseId("boot:abc", 3)).toBe("boot:abc:3");
    expect(parseScreenLeaseId("boot:abc:3")).toEqual({ ownerId: "boot:abc", fence: 3 });
    expect(parseScreenLeaseId("run-1")).toEqual({ ownerId: "run-1", fence: 0 });
  });
});

describe("canTakeScreenLease", () => {
  it("does not let a missing owner or fractional fence displace an active lease", () => {
    expect(canTakeScreenLease("run:1", ":2")).toBe(false);
    expect(canTakeScreenLease("run:1", "other:1.5")).toBe(false);
  });

  it("lets a newer fence reclaim the same bot screen", () => {
    expect(canTakeScreenLease("boot:abc", "run-2:1")).toBe(true);
    expect(canTakeScreenLease("run-1:1", "run-2:2")).toBe(true);
    expect(canTakeScreenLease("run-1:1", "run-1:8")).toBe(true);
  });

  it("rejects a delayed request from an older execution", () => {
    expect(canTakeScreenLease("run-2:2", "run-1:1")).toBe(false);
    expect(canTakeScreenLease("run-1:8", "run-1:1")).toBe(false);
    expect(canTakeScreenLease("run-2:2", undefined)).toBe(false);
    expect(canTakeScreenLease("run-1:2", "run-2:2")).toBe(false);
  });
});

describe("canReleaseScreenLease", () => {
  it("lets the same run release after a takeover fence bump", () => {
    expect(canReleaseScreenLease("run-1:1", "run-1:8")).toBe(true);
    expect(canReleaseScreenLease("run-1:1", "run-1:1")).toBe(true);
  });

  it("keeps a negative suffix in the owner and accepts a zero fence for the same owner", () => {
    expect(canReleaseScreenLease("run:-1", "run:1")).toBe(false);
    expect(canReleaseScreenLease("run", "run:0")).toBe(true);
  });

  it("rejects a stale finalizer after a newer run reclaimed the screen", () => {
    expect(canReleaseScreenLease("run-2:2", "run-1:1")).toBe(false);
    expect(canReleaseScreenLease("run-1:1", "run-2:5")).toBe(false);
  });
});

it("matches CanTake and CanRelease for every bounded owner and fence pair", async () => {
  const { source, config } = modelFiles("screen-lease");
  // Include competing owners at equal fences even though issuance is monotonic.
  const leases = [
    { owner: 0, fence: 0, id: undefined },
    ...[1, 2].flatMap((owner) =>
      [1, 2, 3].map((fence) => ({ owner, fence, id: screenLeaseId(String(owner), fence) })),
    ),
  ];
  const comparisons = leases.flatMap((current) =>
    leases.flatMap((incoming) => {
      const pair = [current.owner, current.fence, incoming.owner, incoming.fence].join(",");
      return [
        `CanTake(${pair}) = ${String(canTakeScreenLease(current.id, incoming.id)).toUpperCase()}`,
        `CanRelease(${pair}) = ${String(canReleaseScreenLease(current.id, incoming.id)).toUpperCase()}`,
      ];
    }),
  );
  const result = await check({
    source: source.replace(
      "====",
      `Stop == FALSE /\\ UNCHANGED vars\nMatchesGuards == ${comparisons.join(" /\\\n  ")}\n====`,
    ),
    config:
      config
        .slice(0, config.indexOf("INVARIANTS"))
        .replace("SPECIFICATION Spec", "INIT Init NEXT Stop") +
      "INVARIANT MatchesGuards\nCHECK_DEADLOCK FALSE",
    livenessCheck: "off",
  });
  expect(result.status, result.failure?.message ?? result.violation?.name).toBe("success");
});
