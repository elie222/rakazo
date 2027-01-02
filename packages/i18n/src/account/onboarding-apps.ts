import { t } from "@lingui/core/macro";
import type { OnboardingFeaturedSlug } from "@rakazo/core";

export function onboardingAppSubtitles(): Record<OnboardingFeaturedSlug, string> {
  return {
    gmail: t`Drafts your replies`,
    googlecalendar: t`Preps you for meetings`,
    googledrive: t`Reads and creates files`,
    github: t`Tracks issues and PRs`,
    notion: t`Searches and updates notes`,
  };
}
