import { t } from "@lingui/core/macro";
import type { SignupSurveySource } from "@rakazo/contracts";
import { SIGNUP_SURVEY_SOURCES, SIGNUP_SURVEY_USES } from "@rakazo/contracts";

export function signupUseChoices() {
  const labels = { personal: t`Personal`, work: t`Work`, both: t`Both` };
  return SIGNUP_SURVEY_USES.map((key) => ({ key, label: labels[key] }));
}

export function signupSourceChoices() {
  const labels: Record<SignupSurveySource, string> = {
    search: t`Search`,
    ai: t`AI (ChatGPT, Claude, etc.)`,
    x: "X (Twitter)",
    youtube: "YouTube",
    instagram: "Instagram",
    tiktok: "TikTok",
    facebook: "Facebook",
    reddit: "Reddit",
    github: "GitHub",
    "app-store": t`App Store / Google Play`,
    friend: t`Friend or colleague`,
    other: t`Other`,
  };
  return SIGNUP_SURVEY_SOURCES.map((key) => ({ key, label: labels[key] }));
}
