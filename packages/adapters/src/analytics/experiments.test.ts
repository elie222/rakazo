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

  it("links trial enrollment to connection attempts and successes without enrolling at signup", () => {
    const capture = vi.fn();
    const experiments = createExperiments("trial-model-picker");
    const tagged = addExperimentTags(
      { capture, setPersonProperties: vi.fn(), flush: async () => {} },
      experiments,
    );
    const tags = experiments.tags("trial-model-picker", "user-1");
    tagged?.capture("user-1", { name: "account_created", surface: "web" });
    tagged?.capture("user-1", { name: "trial_model_picker_assigned" });
    tagged?.capture("user-1", { name: "model_connect_started", method: "oauth" });
    tagged?.capture("user-1", { name: "model_connected", method: "oauth" });
    expect(capture.mock.calls.map((call) => call[3])).toEqual([undefined, tags, tags, tags]);
  });

  it("links mobile signup and return messages even when reply mode is the only test", () => {
    const capture = vi.fn();
    const analytics = { capture, setPersonProperties: vi.fn(), flush: async () => {} };
    const experiments = createExperiments("first-bot-reply-mode");
    const tagged = addExperimentTags(analytics, experiments);
    const signup = { name: "account_created", surface: "ios" } as const;
    const message = { name: "message_sent", trigger: "user" } as const;
    tagged?.capture("user-3", signup);
    tagged?.capture("user-3", message);
    const tags = { "first-bot-reply-mode": "messages" };
    expect(capture.mock.calls).toEqual([
      ["user-3", signup, undefined, tags],
      ["user-3", message, undefined, tags],
    ]);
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
});
