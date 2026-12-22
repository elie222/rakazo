import type { ComputerRef } from "@rakazo/adapter-kit";
import { RELEASED_CONTROL } from "@rakazo/core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  damageRecovery,
  failedProvision,
  failedReplacementState,
  needsWorkspaceRestore,
  provisionRollback,
} from "./computer-recovery.js";

const SEED = 20261215;
const RUNS = 200;

const computerStateArb = fc.constantFrom(
  "booting",
  "running",
  "stopped",
  "suspended",
  "error",
  "quarantined",
);

const refArb: fc.Arbitrary<ComputerRef> = fc.record({
  id: fc.constantFrom("m1", "m2"),
  botId: fc.constant("bot-1"),
  providerRef: fc.constantFrom("ref-a", "ref-b"),
  kind: fc.constantFrom("docker", "boat", "e2b"),
  fresh: fc.option(fc.boolean(), { nil: undefined }),
  ownConnection: fc.option(fc.boolean(), { nil: undefined }),
});

const existingArb = fc.record({
  state: computerStateArb,
  providerRef: fc.option(fc.constantFrom("ref-a", "ref-b"), { nil: null }),
  kind: fc.constantFrom("docker", "boat", "e2b"),
  restorePending: fc.boolean(),
});

const failedProvisionInputArb = fc.record({
  provisioned: fc.option(refArb, { nil: undefined }),
  reconnecting: fc.boolean(),
  pendingRevoke: fc.boolean(),
  incomplete: fc.boolean(),
  damaged: fc.boolean(),
  unsafeStop: fc.boolean(),
  rollbackFailed: fc.boolean(),
  reclaimed: fc.boolean(),
});

describe("computer recovery invariants (property)", () => {
  it("damaged or unsafe stop failures always quarantine and never leave a machine running", () => {
    fc.assert(
      fc.property(existingArb, failedProvisionInputArb, (existing, input) => {
        const result = failedProvision(existing, input);
        const mustQuarantine =
          input.damaged || ((input.reconnecting || input.rollbackFailed) && input.unsafeStop);

        if (mustQuarantine) {
          expect(result.data.state).toBe("quarantined");
        }
        if (input.incomplete || input.damaged) {
          expect(result.data.restorePending).toBe(true);
        }
        if (input.reconnecting && (input.incomplete || existing.restorePending)) {
          expect(result.data.state).not.toBe("running");
        }
        expect(result.releaseControl).toBe(input.damaged && !input.rollbackFailed);
        if (result.releaseControl) {
          expect(result.data).toMatchObject(RELEASED_CONTROL);
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it("reconnecting without fresh replacement or damage never rolls back the live workspace", () => {
    fc.assert(
      fc.property(
        fc.option(refArb, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (ref, reconnecting, damaged) => {
          const target = provisionRollback(ref, reconnecting, damaged);
          if (!ref) {
            expect(target).toBeUndefined();
            return;
          }
          if (reconnecting && !ref.fresh && !damaged) {
            expect(target).toBeUndefined();
          } else {
            expect(target).toBe(ref);
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it("requires a strictly newer home save before allowing another automatic recovery", () => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null }),
        fc.option(fc.integer({ min: 0, max: 1000 }), { nil: null }),
        refArb,
        (homeMs, recoveredMs, ref) => {
          const action = damageRecovery(
            {
              homeRevisionAt: homeMs === null ? null : new Date(homeMs),
              autoRecoveredAt: recoveredMs === null ? null : new Date(recoveredMs),
            },
            ref,
          );
          if (recoveredMs !== null && (homeMs === null || homeMs <= recoveredMs)) {
            expect(action).toBe("quarantine");
          } else {
            expect(action).toBe(ref.fresh ? "destroy" : "stop");
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it("needsWorkspaceRestore is true iff fresh, reclaimed, pending, or mismatched", () => {
    fc.assert(
      fc.property(existingArb, refArb, fc.boolean(), (existing, ref, reclaimed) => {
        const restore = needsWorkspaceRestore(existing, ref, reclaimed);
        const expected =
          reclaimed ||
          existing.restorePending ||
          ref.fresh === true ||
          !existing.providerRef ||
          existing.providerRef !== ref.providerRef ||
          existing.kind !== ref.kind;
        expect(restore).toBe(expected);
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it("replacement failures preserve isolation and sleep states without resurrecting stopped machines", () => {
    fc.assert(
      fc.property(
        computerStateArb,
        fc.constantFrom("saving" as const, "recreating" as const, "stopped" as const),
        fc.boolean(),
        (previous, phase, retained) => {
          const next = failedReplacementState(previous, phase, retained);
          if (phase === "stopped") {
            expect(next).toBeUndefined();
          } else if (retained && (previous === "stopped" || previous === "suspended")) {
            expect(next).toBe(previous);
          } else if (previous === "quarantined") {
            expect(next).toBe("quarantined");
          } else if (previous === "running" && phase === "saving") {
            expect(next).toBe("running");
          } else {
            expect(next).toBe("error");
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });
});
