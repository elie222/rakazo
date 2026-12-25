import type { OnboardingChecklist, SpaceChangeKind } from "@rakazo/contracts";
import { affectsAvatarGeneration, CAPABILITY_READ_PATHS } from "@rakazo/contracts";
import { refreshQueriesAfterInFlight, refreshQueriesAfterSignal } from "@rakazo/core";
import type { QueryFilters } from "@tanstack/react-query";
import {
  GLOBAL_LOCAL_RESOURCES_KEY,
  isGlobalLocalResourcesKey,
} from "../computers/local-resources";
import { queryClient } from "./query";
import type { RpcClient } from "./rpc";

type ReadChangeKind = Exclude<SpaceChangeKind, "computerUpdates">;
/** A procedure as its query key ends, typed so a renamed procedure fails to compile here. */
type Procedure = {
  [Router in keyof RpcClient & string]: readonly [Router, keyof RpcClient[Router] & string];
}[keyof RpcClient & string];

const READS: Record<ReadChangeKind, readonly Procedure[]> = {
  browserRouting: [
    ["bots", "browserEgress"],
    ["spaceSettings", "browser"],
  ],
  browserSync: [["browserSync", "status"]],
  deploymentModel: [],
  botTemplates: [
    ["bots", "templates"],
    ["bots", "templateSharing"],
    ["bots", "templateShares"],
  ],
  capabilities: [],
  integrationInventory: [["organizations", "integrations"]],
  integrations: [
    ["connections", "catalog"],
    ["connections", "list"],
    ["connections", "tools"],
  ],
  memory: [
    ["memory", "providerConfig"],
    ["memory", "list"],
    ["memory", "budget"],
    ["memory", "suggestions"],
  ],
  localResources: [["computer", "localResources"]],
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
  ],
  routines: [
    ["routines", "list"],
    ["routines", "listForMentions"],
    ["calendar", "range"],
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
  cart: [["threads", "cart"]],
  board: [
    ["tickets", "list"],
    ["tickets", "comments"],
  ],
  vault: [["vault", "list"]],
  pages: [
    ["pages", "chatPins"],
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
    ["bots", "emailAddress"],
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

const ONBOARDING_CHECKLIST_CHANGE_KINDS = new Set<ReadChangeKind>([
  "integrations",
  "capabilities",
  "runs",
  "routines",
]);

/** Refreshes the onboarding checklist without aborting an in-flight read. */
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
  await refreshQueriesAfterInFlight(client, filters);
}

const hasScopeInput = (options: unknown) => {
  const input =
    options && typeof options === "object" && "input" in options ? options.input : undefined;
  return Boolean(input && typeof input === "object" && "scope" in input && input.scope);
};

export function refreshSpaceMembers() {
  const filters: QueryFilters = {
    predicate: ({ queryKey: [path] }) =>
      Array.isArray(path) && path.slice(-3).join(".") === "spaces.members.list",
  };
  return refreshQueriesAfterInFlight(queryClient, filters);
}

/** Reads again what the server says may have changed; only screens showing it refetch. */
export async function spaceChanged(kind: SpaceChangeKind, client = queryClient): Promise<void> {
  if (kind === "computerUpdates")
    return refreshQueriesAfterSignal<QueryFilters>(client, {
      queryKey: GLOBAL_LOCAL_RESOURCES_KEY,
      exact: true,
    });
  const procedures = READS[kind].map((procedure) => procedure.join("."));
  const filters: QueryFilters = {
    predicate: ({ queryKey }) => {
      const [path, options, segment] = queryKey;
      if (kind === "localResources" && isGlobalLocalResourcesKey(queryKey)) return true;
      if (!Array.isArray(path)) return false;
      // The credential provider reads, kept under their own key in the space's.
      if (kind === "vault" && segment === "credential-providers") return true;
      if (kind === "deploymentModel")
        return path[2] === "me" || path[2] === "models" || path[2] === "cloudAccounts";
      if (
        kind === "preferences" &&
        (path[2] === "me" ||
          path.slice(-3).join(".") === "models.organizationConnections.available")
      )
        return true;
      // A main-model change reaches every Space that inherits it. Only the applied role reads
      // refetch; a role read for an explicit scope belongs to an editor that keeps its own copy.
      if (kind === "preferences" && path.slice(-2).join(".") === "models.role")
        return !hasScopeInput(options);
      if (path.slice(-2).join("/") === "botAvatars/generation")
        return affectsAvatarGeneration(kind);
      if (kind === "capabilities") {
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
      return procedures.includes(path.slice(-2).join("."));
    },
  };
  const checklistRefresh = ONBOARDING_CHECKLIST_CHANGE_KINDS.has(kind)
    ? refreshOnboardingChecklist(client)
    : undefined;
  // Every open chat reads the Space's limits, so a capabilities change lets a read in flight finish.
  if (kind === "capabilities") await refreshQueriesAfterInFlight(client, filters);
  else await refreshQueriesAfterSignal(client, filters);
  await checklistRefresh;
  if (kind === "preferences") preferencesChanges.dispatchEvent(new Event("change"));
}
