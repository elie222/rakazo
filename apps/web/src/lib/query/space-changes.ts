import type { OnboardingChecklist, SpaceChangeKind } from "@rakazo/contracts";
import { CAPABILITY_READ_PATHS } from "@rakazo/contracts";
import { refreshQueriesAfterInFlight, refreshQueriesAfterSignal } from "@rakazo/core";
import type { QueryFilters } from "@tanstack/react-query";
import { queryClient } from "./query";
import type { RpcClient } from "./rpc";

type ReadChangeKind = Exclude<SpaceChangeKind, "computerUpdates">;
/** A procedure as its query key ends, typed so a renamed procedure fails to compile here. */
type Procedure = {
  [Router in keyof RpcClient & string]: readonly [Router, keyof RpcClient[Router] & string];
}[keyof RpcClient & string];

const READS: Record<ReadChangeKind, readonly Procedure[]> = {
  browserRouting: [["bots", "browserEgress"]],
  deploymentModel: [],
  botTemplates: [
    ["bots", "templates"],
    ["bots", "templateSharing"],
    ["bots", "templateShares"],
  ],
  capabilities: [],
  integrations: [
    ["connections", "catalog"],
    ["connections", "list"],
    ["connections", "tools"],
    ["onboarding", "checklist"],
  ],
  memory: [
    ["memory", "providerConfig"],
    ["memory", "list"],
    ["memory", "budget"],
    ["memory", "suggestions"],
  ],
  preferences: [
    ["apiKeys", "list"],
    ["mcpClients", "list"],
    ["approvalRules", "list"],
    ["approvalRules", "effective"],
    ["autoReview", "get"],
    ["spaceSettings", "overrides"],
    ["models", "credentials"],
    ["models", "forRole"],
    ["models", "list"],
    ["voice", "catalog"],
    ["voice", "credentials"],
    ["voice", "status"],
    ["voice", "voices"],
    ["voice", "models"],
  ],
  runs: [
    ["runs", "list"],
    ["routines", "history"],
    ["usage", "breakdown"],
    ["mail", "threads"],
    ["onboarding", "checklist"],
  ],
  routines: [
    ["routines", "list"],
    ["calendar", "range"],
    ["onboarding", "checklist"],
  ],
  nativeCalendar: [],
  deviceWork: [],
  meetingCalendar: [
    ["meetingCalendar", "upcoming"],
    ["calendar", "range"],
  ],
  meetings: [
    ["meetings", "list"],
    ["meetings", "transcript"],
    ["calendar", "range"],
  ],
  artifacts: [["artifacts", "listSpace"]],
  messagePins: [["threads", "pins"]],
  board: [
    ["tickets", "list"],
    ["tickets", "comments"],
  ],
  vault: [["vault", "list"]],
  pages: [
    ["pages", "get"],
    ["pages", "list"],
    ["pins", "list"],
    ["pageReviews", "get"],
    ["pageReviews", "list"],
    ["pageReviews", "grants"],
    ["pageReviews", "comments"],
    ["pageReviews", "draft"],
  ],
  pins: [
    ["pins", "list"],
    ["collections", "list"],
    ["collections", "get"],
  ],
  collections: [
    ["collections", "list"],
    ["collections", "get"],
    ["calendar", "range"],
  ],
  mail: [
    ["mail", "mailboxes"],
    ["mail", "threads"],
    ["mail", "thread"],
  ],
};

export const isReadChangeKind = (kind: string): kind is ReadChangeKind =>
  Object.hasOwn(READS, kind);

export const preferencesChanges = new EventTarget();

export function isOnboardingChecklistIncomplete(data: unknown): boolean {
  if (!data || typeof data !== "object" || !("eligible" in data) || !("steps" in data)) {
    return true;
  }
  const checklist = data as Pick<OnboardingChecklist, "eligible" | "steps">;
  return checklist.eligible && checklist.steps.some((step) => !step.completed);
}

/** Refreshes the onboarding checklist after a roster change if steps remain incomplete. */
export async function refreshOnboardingChecklist(client = queryClient): Promise<void> {
  const filters: QueryFilters = {
    predicate: (query) => {
      const [path] = query.queryKey;
      return (
        Array.isArray(path) &&
        path.slice(-2).join(".") === "onboarding.checklist" &&
        isOnboardingChecklistIncomplete(query.state.data)
      );
    },
  };
  await refreshQueriesAfterSignal(client, filters);
}

/** Reads again what the server says may have changed; only screens showing it refetch. */
export async function spaceChanged(kind: ReadChangeKind, client = queryClient): Promise<void> {
  const procedures = READS[kind].map((procedure) => procedure.join("."));
  const filters: QueryFilters = {
    predicate: (query) => {
      const [path, , segment] = query.queryKey;
      if (!Array.isArray(path)) return false;
      const tail = path.slice(-2).join(".");
      // The credential provider reads, kept under their own key in the space's.
      if (kind === "vault" && segment === "credential-providers") return true;
      if (kind === "deploymentModel") return path[2] === "me" || path[2] === "models";
      if (
        kind === "preferences" &&
        (path[2] === "me" ||
          path.slice(-3).join(".") === "models.organizationConnections.available")
      )
        return true;
      if (kind === "capabilities") {
        if (tail === "onboarding.checklist") {
          return isOnboardingChecklistIncomplete(query.state.data);
        }
        return CAPABILITY_READ_PATHS.some(
          (procedure) => path.slice(-procedure.split("/").length).join("/") === procedure,
        );
      }
      if (kind === "collections" && (path[2] === "collections" || path[2] === "calendar")) {
        return true;
      }
      if (kind === "mail" && path[2] === "mail") {
        return true;
      }
      if (tail === "onboarding.checklist") {
        return procedures.includes(tail) && isOnboardingChecklistIncomplete(query.state.data);
      }
      return procedures.includes(tail);
    },
  };
  // Every open chat reads the Space's limits, so a capabilities change lets a read in flight finish.
  if (kind === "capabilities") await refreshQueriesAfterInFlight(client, filters);
  else await refreshQueriesAfterSignal(client, filters);
  if (kind === "preferences") preferencesChanges.dispatchEvent(new Event("change"));
}
