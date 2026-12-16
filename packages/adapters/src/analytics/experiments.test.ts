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

  it("uses the same assignment for signup and worker run events during the test", () => {
    const capture = vi.fn();
    const analytics = { capture, setPersonProperties: vi.fn(), flush: async () => {} };
    const experiments = createExperiments("signup-survey-order");
    const tagged = addExperimentTags(analytics, experiments);
    const signup = { name: "account_created", surface: "web" } as const;
    const completion = { name: "run_completed", trigger: "user" } as const;
    const tags = experiments.tags("signup-survey-order", "user-1");
    tagged?.capture("user-1", signup);
    tagged?.capture("user-1", completion);
    const mobileSignup = { ...signup, surface: "ios" } as const;
    tagged?.capture("user-2", mobileSignup);
    expect(capture.mock.calls).toEqual([
      ["user-1", signup, undefined, tags],
      ["user-1", completion, undefined, tags],
      ["user-2", mobileSignup, undefined, undefined],
    ]);
    expect(addExperimentTags(analytics, createExperiments(undefined))).toBe(analytics);
  });

  it("tags every running experiment from the catalog, not just hardcoded keys", () => {
    const capture = vi.fn();
    const analytics = { capture, setPersonProperties: vi.fn(), flush: async () => {} };
    const experiments = createExperiments("fixture-test", catalog);
    const event = { name: "screen_viewed", surface: "web", screen: "home" } as const;
    const tagged = addExperimentTags(analytics, experiments);
    tagged?.capture("user-1", event);
    expect(capture).toHaveBeenCalledWith("user-1", event, undefined, {
      "fixture-test": experiments.variant("fixture-test", "user-1"),
    });
  });

  it("does not tag experiments that are not running", () => {
    const capture = vi.fn();
    const analytics = { capture, setPersonProperties: vi.fn(), flush: async () => {} };
    const experiments = createExperiments("", catalog);
    const event = { name: "screen_viewed", surface: "web", screen: "home" } as const;
    const tagged = addExperimentTags(analytics, experiments);
    tagged?.capture("user-1", event);
    expect(capture).toHaveBeenCalledWith("user-1", event);
  });
});
