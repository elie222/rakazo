import type { RunActivityRow } from "@rakazo/contracts";
import type { ActivityListFilters } from "@rakazo/core/activity-filters";
import {
  filterActivityRuns as filterRuns,
  runMatchesActivityFilters as matchesFilters,
} from "@rakazo/core/activity-filters";
import { activityPreview } from "@rakazo/i18n/activity";

export type { ActivityListFilters, ActivityStatusFilter } from "@rakazo/core/activity-filters";
export {
  activityFiltersActive,
  clearActivityFilterField,
  emptyActivityFilters,
} from "@rakazo/core/activity-filters";

export function runMatchesActivityFilters(run: RunActivityRow, filters: ActivityListFilters) {
  return matchesFilters(run, filters, activityPreview);
}

export function filterActivityRuns(runs: RunActivityRow[], filters: ActivityListFilters) {
  return filterRuns(runs, filters, activityPreview);
}
