import type { MenuAction } from "@expo/ui/community/menu";
import { t } from "@lingui/core/macro";
import type { OrganizationList } from "@rakazo/contracts";
import {
  activeOrganizationForSpace,
  createListeners,
  errorStatus,
  hasMultipleOrganizations,
  organizationLandingSpaceId,
  organizationOfSpace,
  refreshQueriesAfterSignal,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { tokens } from "@rakazo/ui-tokens";
import type { QueryFilters } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import { selectedSpaceId } from "../api/api";
import {
  adoptDeletedSpaceFallback,
  loadOrganizationSpaces,
  rememberOrganizationSpace,
  selectSpace,
} from "../api/api-server";
import { currentSessionAccountGeneration } from "../api/session";
import { navigatorMounted } from "../navigation/navigator-mounted";
import { queryClient, removeSpaceQueries, rpcQuery } from "../query/query";

export type Organization = OrganizationList["organizations"][number];

const ORGANIZATION_ACTION_PREFIX = "organization:";

let switchEpoch = 0;
const switchListeners = createListeners();

/** Bumped after the selection moves to another organization, so the inbox remounts. */
export function organizationSwitchEpoch(): number {
  return switchEpoch;
}

export function subscribeOrganizationSwitch(listener: () => void): () => void {
  return switchListeners.subscribe(listener);
}

function noteOrganizationSwitch(): void {
  switchEpoch += 1;
  switchListeners.emit();
}

/** A server without organizations refuses the list, so it is not asked again. */
function organizationsQuery() {
  return {
    ...rpcQuery("organizations/list"),
    retry: (failures: number, error: Error) => {
      const status = (error as { status?: number }).status;
      return failures < 2 && (status === undefined || status >= 500);
    },
  };
}

/** Servers without organizations never answer, which hides every organization control. */
export function useOrganizations(enabled = true) {
  return useQuery({ ...organizationsQuery(), enabled }, queryClient);
}

/** Loads the list when it is missing or stale, as after a failed first try. */
export function ensureOrganizations(): Promise<void> {
  return queryClient.prefetchQuery(organizationsQuery());
}

/** The organization of the selected Space, which the server's answer may not have caught up to. */
export function activeOrganization(list: OrganizationList | undefined): Organization | undefined {
  return activeOrganizationForSpace(list, selectedSpaceId());
}

export function refreshOrganizations(): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[3] === "organizations/list",
  });
}

/**
 * After the server says organizations may have changed: their list, any members list shown, and
 * what their plan or computer sizes decide.
 */
export async function refreshOrganizationReads(): Promise<void> {
  // An inbox prefetch has no observer and could otherwise overwrite the invalidation.
  await queryClient.cancelQueries({
    type: "inactive",
    predicate: ({ queryKey }) => queryKey.includes("organizations/list"),
  });
  return refreshQueriesAfterSignal<QueryFilters>(queryClient, {
    predicate: ({ queryKey }) =>
      queryKey.includes("me") ||
      queryKey.includes("organizations/list") ||
      queryKey.includes("organizations/members/list") ||
      queryKey.includes("billing/status") ||
      queryKey.includes("cloudComputers/size/get") ||
      queryKey.includes("models/organizationConnections/available"),
  });
}

/** On a roster signal, someone in several organizations re-reads which ones have unread chats. */
export function refreshOrganizationUnread(): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: ({ queryKey, state }) =>
      queryKey.includes("organizations/list") &&
      hasMultipleOrganizations(state.data as OrganizationList | undefined),
  });
}

/** Organization rows with a check on the active one; none until there is a second. */
export function organizationSwitchActions(list: OrganizationList | undefined): MenuAction[] {
  if (!hasMultipleOrganizations(list)) return [];
  return organizationActions(list);
}

/** Every organization row, the active one checked, even when it is the only one. */
export function organizationActions(list: OrganizationList | undefined): MenuAction[] {
  if (!list) return [];
  const active = activeOrganization(list);
  return list.organizations.map((organization) => {
    const current = organization.id === active?.id;
    const unread = !current && organization.hasUnread === true;
    return {
      id: `${ORGANIZATION_ACTION_PREFIX}${organization.id}`,
      title: organization.name,
      state: current ? "on" : "off",
      // iOS draws the symbol, Android the tinted name.
      ...(unread ? { image: "circle.fill" as const, titleColor: tokens.unread } : {}),
    };
  });
}

export function organizationForAction(
  list: OrganizationList | undefined,
  action: string,
): Organization | undefined {
  if (!action.startsWith(ORGANIZATION_ACTION_PREFIX)) return undefined;
  const id = action.slice(ORGANIZATION_ACTION_PREFIX.length);
  return list?.organizations.find((organization) => organization.id === id);
}

function returnHome(): void {
  if (!navigatorMounted()) return;
  if (router.canDismiss()) router.dismissAll();
  router.replace("/");
}

async function enterSpace(
  spaceId: string,
  leaving: Organization | undefined,
  select = selectSpace,
): Promise<boolean> {
  const account = currentSessionAccountGeneration();
  const current = selectedSpaceId();
  if (leaving && current) await rememberOrganizationSpace(leaving.id, current);
  if (
    account !== currentSessionAccountGeneration() ||
    !(await select(spaceId).catch(() => false)) ||
    account !== currentSessionAccountGeneration()
  )
    return false;
  if (leaving) removeSpaceQueries(leaving.spaceIds);
  void refreshOrganizations();
  noteOrganizationSwitch();
  return true;
}

let switching: Promise<boolean> | null = null;

// A manual organization pick supersedes an inbox tap as soon as it is queued.
let latestOpen = 0;

export async function openInboxChat(
  spaceId: string | undefined,
  open: () => void,
  onFailure: () => void,
) {
  const request = ++latestOpen;
  const account = currentSessionAccountGeneration();
  const current = () => request === latestOpen && account === currentSessionAccountGeneration();
  const selected =
    !spaceId ||
    (await bestEffort(
      "select chat Space",
      selectSpaceAcrossOrganizations(
        spaceId,
        async (id) => current() && (selectedSpaceId() === id || selectSpace(id, current)),
      ),
    ));
  if (!current()) return;
  if (selected) open();
  else onFailure();
}

/**
 * Opens `target` where this device last left it, and returns to its inbox. A pick made while a
 * switch is still under way waits for it, then switches again, so the last pick wins.
 */
export function switchOrganization(
  target: Organization,
  organizations: readonly Organization[],
): Promise<boolean> {
  latestOpen++;
  return afterPendingSwitch(() => switchNow(target, organizations));
}

async function afterPendingSwitch(run: () => Promise<boolean>): Promise<boolean> {
  const account = currentSessionAccountGeneration();
  const previous = switching;
  const next = (async () => {
    await previous?.catch(() => false);
    return account === currentSessionAccountGeneration() && run();
  })();
  switching = next;
  try {
    return await next;
  } finally {
    if (switching === next) switching = null;
  }
}

async function switchNow(
  target: Organization,
  organizations: readonly Organization[],
): Promise<boolean> {
  const leaving = organizationOfSpace(organizations, selectedSpaceId());
  if (leaving?.id === target.id) return true;
  const account = currentSessionAccountGeneration();
  const landing = organizationLandingSpaceId(target, await loadOrganizationSpaces());
  if (account !== currentSessionAccountGeneration() || !(await enterSpace(landing, leaving)))
    return false;
  returnHome();
  return true;
}

/**
 * Whether the newest list read, from any Space, puts this one in the selected organization. Older
 * lists and ones the server has since changed may not: a guest Space moves when its guest joins.
 */
function inSelectedOrganization(spaceId: string): boolean {
  const [newest] = queryClient
    .getQueryCache()
    .findAll({
      predicate: ({ queryKey, state }) => queryKey[3] === "organizations/list" && !!state.data,
    })
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  if (!newest || newest.state.isInvalidated) return false;
  const { organizations } = newest.state.data as OrganizationList;
  return !!organizationOfSpace(organizations, selectedSpaceId())?.spaceIds.includes(spaceId);
}

/**
 * Selects a Space a notification or link points at. One in another organization switches to it,
 * remembering where this one was left; the opened chat stays on top. A failed list read falls
 * back to the last one this session had, so the Space being left is still remembered.
 */
export async function selectSpaceAcrossOrganizations(
  spaceId: string,
  select?: typeof selectSpace,
): Promise<boolean> {
  return afterPendingSwitch(async () => {
    if (selectedSpaceId() === spaceId) return select ? select(spaceId) : true;
    if (inSelectedOrganization(spaceId)) return (select ?? selectSpace)(spaceId);
    const account = currentSessionAccountGeneration();
    const query = organizationsQuery();
    const list = await queryClient
      .fetchQuery({ ...query, retry: false })
      .catch((error: unknown) => {
        const cached = queryClient.getQueryData(query.queryKey);
        const status = errorStatus(error);
        // On a cold link the space being left may be paused or inaccessible.
        if (cached || (status !== 403 && status !== 401) || spaceId === selectedSpaceId())
          return cached;
        return queryClient
          .fetchQuery({ ...rpcQuery("organizations/list", {}, spaceId), retry: false })
          .catch(() => undefined);
      });
    if (account !== currentSessionAccountGeneration()) return false;
    const leaving = organizationOfSpace(list?.organizations ?? [], selectedSpaceId());
    if (!leaving || leaving.spaceIds.includes(spaceId)) return (select ?? selectSpace)(spaceId);
    return enterSpace(spaceId, leaving, select);
  });
}

/**
 * After the server deleted `deleted`, opens the Space it chose and returns to the inbox. Throws,
 * leaving the screen in place, when no Space could be selected.
 */
export async function leaveDeletedOrganization(
  deleted: Organization,
  activeSpaceId: string,
): Promise<void> {
  const selected =
    (await selectSpace(activeSpaceId).catch(() => false)) ||
    (await adoptDeletedSpaceFallback(activeSpaceId));
  if (!selected) throw new Error(t`Could not switch spaces`);
  removeSpaceQueries(deleted.spaceIds);
  void refreshOrganizations();
  noteOrganizationSwitch();
  returnHome();
}
