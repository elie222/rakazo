import { SandboxMemoryFullError } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { damageRecovery, failedProvision, failedReplacementState } from "./computer-recovery.js";

const ref = { id: "machine", botId: "bot", providerRef: "machine", kind: "fake" };
const existing = { ...ref, state: "running", restorePending: false };
const reconnect = {
  provisioned: ref,
  reconnecting: true,
  pendingRevoke: false,
  incomplete: false,
  damaged: false,
  unsafeStop: false,
  rollbackFailed: false,
};

describe("computer recovery transitions", () => {
  it("requires a strictly newer save even when the provider returns a fresh machine", () => {
    const autoRecoveredAt = new Date(10);
    for (const homeRevisionAt of [null, new Date(9), new Date(10)]) {
      expect(damageRecovery({ autoRecoveredAt, homeRevisionAt }, { ...ref, fresh: true })).toBe(
        "quarantine",
      );
    }
    const saved = { autoRecoveredAt, homeRevisionAt: new Date(11) };
    expect(damageRecovery(saved, ref)).toBe("stop");
    expect(damageRecovery(saved, { ...ref, fresh: true })).toBe("destroy");
  });

  it("keeps control fenced when stopping a damaged reconnect fails", () => {
    const failure = failedProvision(existing, {
      ...reconnect,
      damaged: true,
      rollbackFailed: true,
    });
    expect(failure.data).toEqual({ state: "quarantined", restorePending: true });
    expect(failure.releaseControl).toBe(false);
    expect(failure.kept).toBeUndefined();
  });

  it("quarantines an unsafe reconnect even when the same guest still needs its workspace", () => {
    const failure = failedProvision(
      { ...existing, restorePending: true },
      { ...reconnect, unsafeStop: true },
    );
    expect(failure.data).toEqual({ state: "quarantined" });
  });

  it("retains the restore requirement when rollback fails after reclaiming the same machine", () => {
    const failure = failedProvision(
      { ...existing, state: "booting" },
      {
        ...reconnect,
        reconnecting: false,
        incomplete: true,
        rollbackFailed: true,
      },
    );
    expect(failure.kept).toBe(ref);
    expect(failure.data).toMatchObject({ state: "error", restorePending: true });
  });

  it.each(["machine", "replacement"])(
    "never adopts a fresh guest at %s when cleanup fails before the first save",
    (providerRef) => {
      const original = { ...existing, state: "suspended", homeRevision: "empty" };
      const failure = failedProvision(original, {
        ...reconnect,
        provisioned: { ...ref, providerRef, fresh: true },
        reconnecting: false,
        rollbackFailed: true,
      });
      expect(failure.kept).toBeUndefined();
      expect(failure.data).toEqual({ state: "quarantined" });
    },
  );

  it.each(["stopped", "suspended"])(
    "keeps a %s computer as it was when there is no memory to start it",
    (state) => {
      const failure = failedProvision(
        { ...existing, state },
        { ...reconnect, reconnecting: false, error: new SandboxMemoryFullError() },
      );
      expect(failure.data).toEqual({ state });
      expect(failure.releaseControl).toBe(false);
      expect(failure.kept).toBeUndefined();
    },
  );

  it("preserves isolation across replacement failures only until the stop commits", () => {
    expect(failedReplacementState("quarantined", "recreating", false)).toBe("quarantined");
    expect(failedReplacementState("quarantined", "stopped", false)).toBeUndefined();
  });
});
