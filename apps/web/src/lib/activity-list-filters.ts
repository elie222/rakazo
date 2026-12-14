import type { RunActivityRow } from "@autobots/contracts";
import type { ActivityListFilters } from "@autobots/core/activity-filters";
import {
  filterActivityRuns as filterRuns,
  runMatchesActivityFilters as matchesFilters,
} from "@autobots/core/activity-filters";
import { activityPreview } from "@autobots/i18n/activity";

export type { ActivityListFilters, ActivityStatusFilter } from "@autobots/core/activity-filters";
export {
  activityFiltersActive,
  clearActivityFilterField,
  emptyActivityFilters,
} from "@autobots/core/activity-filters";

export function runMatchesActivityFilters(run: RunActivityRow, filters: ActivityListFilters) {
  return matchesFilters(run, filters, activityPreview);
}

export function filterActivityRuns(runs: RunActivityRow[], filters: ActivityListFilters) {
  return filterRuns(runs, filters, activityPreview);
}
