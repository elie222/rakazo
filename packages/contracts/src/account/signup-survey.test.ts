import { describe, expect, it } from "vitest";
import {
  resolveSignupWalkthroughStep,
  SIGNUP_SURVEY_TEAM_SIZE_CHOICES,
  signupSurveyAnswers,
  signupSurveySourceValue,
  signupWalkthrough,
} from "./signup-survey.js";

describe("signup survey answers", () => {
  it("sends an empty survey when everything is blank", () => {
    expect(signupSurveyAnswers({ reason: "  ", source: "" })).toEqual({});
  });

  it("trims answers and keeps team size for work", () => {
    expect(
      signupSurveyAnswers({
        reason: "  Triage support email ",
        use: "work",
        teamSize: "11-50",
        source: " A friend ",
      }),
    ).toEqual({
      reason: "Triage support email",
      use: "work",
      teamSize: "11-50",
      source: "A friend",
    });
  });

  it("keeps team size for both", () => {
    expect(signupSurveyAnswers({ reason: "", use: "both", teamSize: "2-10", source: "" })).toEqual({
      use: "both",
      teamSize: "2-10",
    });
  });

  it("drops a team size picked before switching to personal", () => {
    expect(
      signupSurveyAnswers({ reason: "", use: "personal", teamSize: "2-10", source: "" }),
    ).toEqual({ use: "personal" });
  });

  it("labels team sizes with en dashes and 200+", () => {
    expect(SIGNUP_SURVEY_TEAM_SIZE_CHOICES.map((choice) => choice.label)).toEqual([
      "1",
      "2–10",
      "11–50",
      "51–200",
      "200+",
    ]);
  });

  it("maps an orphaned team-size step back to use when work/both is not selected", () => {
    expect(resolveSignupWalkthroughStep("team-size", undefined)).toBe("use");
    expect(resolveSignupWalkthroughStep("team-size", "personal")).toBe("use");
    expect(resolveSignupWalkthroughStep("team-size", "work")).toBe("team-size");
    expect(signupWalkthrough("team-size", "personal").nextStep).toBe("source");
    expect(signupWalkthrough("source", "personal").prevStep).toBe("use");
    expect(signupWalkthrough("source", "work").prevStep).toBe("team-size");
  });

  it("resolves preset and custom other source answers", () => {
    expect(signupSurveySourceValue(undefined, "Podcast")).toBe("");
    expect(signupSurveySourceValue("youtube", "Podcast")).toBe("youtube");
    expect(signupSurveySourceValue("other", "  A podcast  ")).toBe("A podcast");
    expect(signupSurveySourceValue("other", "   ")).toBe("other");
  });
});
