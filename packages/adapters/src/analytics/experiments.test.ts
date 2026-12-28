import { describe, expect, it, vi } from "vitest";
import { addExperimentTags, createExperiments } from "./experiments.js";

const catalog = { "fixture-test": ["control", "treatment"] } as const;

describe("experiments", () => {
  it("shows everyone the control unless the experiment is running", () => {
    for (const running of [undefined, "", "unknown-test"]) {
      const experiments = createExperiments(running, catalog);
      expect(experiments.variant("fixture-test", "org-1")).toBe("control");
      expect(experiments.tags("fixture-test", "org-1")).toBeUndefined();
    }
  });

  it("keeps each subject on one variant and splits subjects about evenly", () => {
    const experiments = createExperiments("other, fixture-test", catalog);
    const ids = Array.from({ length: 2000 }, (_, index) => `org-${index}`);
    const variants = ids.map((id) => experiments.variant("fixture-test", id));
    expect(variants).toEqual(ids.map((id) => experiments.variant("fixture-test", id)));
    const treated = variants.filter((variant) => variant === "treatment").length;
    expect(treated).toBeGreaterThan(900);
    expect(treated).toBeLessThan(1100);
    expect(experiments.tags("fixture-test", "org-1")).toEqual({
      "fixture-test": experiments.variant("fixture-test", "org-1"),
    });
  });

  it("tags only the events a running experiment is judged on", () => {
    const capture = vi.fn();
    const experiments = createExperiments("first-routine-offer");
    const tagged = addExperimentTags(
      { capture, setPersonProperties: vi.fn(), flush: async () => {} },
      experiments,
    );
    const tags = experiments.tags("first-routine-offer", "user-1");
    tagged?.capture("user-1", { name: "model_connected", method: "oauth" });
    tagged?.capture("user-1", { name: "account_created", surface: "web" });
    tagged?.capture("user-1", { name: "routine_created", triggerKind: "schedule", origin: "bot" });
    expect(capture.mock.calls.map((call) => call[3])).toEqual([undefined, tags, tags]);
  });

  it("uses the same assignment for signup and worker run events during the test", () => {
    const capture = vi.fn();
    const analytics = { capture, setPersonProperties: vi.fn(), flush: async () => {} };
    const experiments = createExperiments("onboarding-walkthrough");
    const tagged = addExperimentTags(analytics, experiments);
    const signup = { name: "account_created", surface: "web" } as const;
    const completion = { name: "run_completed", trigger: "user" } as const;
    const tags = experiments.tags("onboarding-walkthrough", "user-1");
    tagged?.capture("user-1", signup);
    tagged?.capture("user-1", completion);
    expect(capture.mock.calls).toEqual([
      ["user-1", signup, undefined, tags],
      ["user-1", completion, undefined, tags],
    ]);
    expect(addExperimentTags(analytics, createExperiments(undefined))).toBe(analytics);
  });
});

it("only tags user run outcomes for native live memory", () => {
  const experiments = createExperiments("native-live-memory");
  const capture = vi.fn();
  const analytics = addExperimentTags(
    { capture, setPersonProperties: vi.fn(), flush: async () => {} },
    experiments,
  );
  analytics?.capture("owner", { name: "run_completed", trigger: "user" });
  analytics?.capture("owner", { name: "run_started", trigger: "user" });
  expect(capture.mock.calls.map((call) => call[3])).toEqual([
    experiments.tags("native-live-memory", "owner"),
    undefined,
  ]);
});
