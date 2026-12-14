import type { RunActivityRow, RunStatus } from "@autobots/contracts";

export const ACTIVITY_STATUSES: readonly RunStatus[] = [
  "running",
  "queued",
  "leased",
  "waiting_input",
  "waiting_takeover",
  "completed",
  "failed",
  "cancelled",
];

export type ActivityStatusFilter = RunStatus | "all";

export type ActivityDateRange = {
  from: string;
  to: string;
};

export type ActivityListFilters = {
  query: string;
  status: ActivityStatusFilter;
  dateRange: ActivityDateRange;
};

export const emptyActivityFilters = (): ActivityListFilters => ({
  query: "",
  status: "all",
  dateRange: { from: "", to: "" },
});

export function activityFiltersActive(filters: ActivityListFilters): boolean {
  return (
    filters.query.trim().length > 0 ||
    filters.status !== "all" ||
    filters.dateRange.from.length > 0 ||
    filters.dateRange.to.length > 0
  );
}

function normalizeActivitySearch(text: string): string {
  // Lowercasing can create new composable sequences, so normalize again afterward.
  return text.normalize("NFC").toLowerCase().normalize("NFC");
}

type SearchableRun = Pick<RunActivityRow, "botName" | "groupName" | "status" | "updatedAt">;

function activitySearchHaystack(run: SearchableRun, preview: string): string {
  const parts = [run.botName];
  if (run.groupName) {
    parts.push(run.groupName, `${run.botName} ${run.groupName}`);
  }
  parts.push(preview);
  return normalizeActivitySearch(parts.join(" "));
}

function parseDayStart(isoDate: string): number | null {
  const value = Date.parse(`${isoDate}T00:00:00`);
  return Number.isNaN(value) ? null : value;
}

function parseDayEnd(isoDate: string): number | null {
  const value = Date.parse(`${isoDate}T23:59:59.999`);
  return Number.isNaN(value) ? null : value;
}

export function runMatchesActivityFilters<Run extends SearchableRun>(
  run: Run,
  filters: ActivityListFilters,
  preview: (run: Run) => string,
): boolean {
  const q = normalizeActivitySearch(filters.query.trim());
  if (q.length > 0 && !activitySearchHaystack(run, preview(run)).includes(q)) return false;

  if (filters.status !== "all" && run.status !== filters.status) return false;

  // A From after To is read as the range between the two dates, not as one that matches nothing.
  const { from, to } = filters.dateRange;
  const swap = from.length > 0 && to.length > 0 && from > to;
  const first = swap ? to : from;
  const last = swap ? from : to;
  const fromMs = first ? parseDayStart(first) : null;
  const toMs = last ? parseDayEnd(last) : null;
  if (fromMs == null && toMs == null) return true;

  const runMs = Date.parse(run.updatedAt);
  if (Number.isNaN(runMs)) return false;
  if (fromMs != null && runMs < fromMs) return false;
  if (toMs != null && runMs > toMs) return false;

  return true;
}

export function filterActivityRuns<Run extends SearchableRun>(
  runs: Run[],
  filters: ActivityListFilters,
  preview: (run: Run) => string,
): Run[] {
  if (!activityFiltersActive(filters)) return runs;
  return runs.filter((run) => runMatchesActivityFilters(run, filters, preview));
}

export function clearActivityFilterField(
  filters: ActivityListFilters,
  field: "query" | "status" | "from" | "to",
): ActivityListFilters {
  if (field === "query") return { ...filters, query: "" };
  if (field === "status") return { ...filters, status: "all" };
  if (field === "from") return { ...filters, dateRange: { ...filters.dateRange, from: "" } };
  return { ...filters, dateRange: { ...filters.dateRange, to: "" } };
}
