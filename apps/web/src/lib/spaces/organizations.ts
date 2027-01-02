import type { OrganizationList, Space } from "@rakazo/contracts";
import {
  hasMultipleOrganizations,
  organizationLandingSpaceId,
  organizationOfSpace,
  refreshQueriesAfterSignal,
} from "@rakazo/core";
import type { QueryFilters } from "@tanstack/react-query";
import { hashKey, queryOptions, useQuery } from "@tanstack/react-query";
import {
  lastChatKey,
  queryClient,
  spaceQueries,
  spaceSeedKey,
  useQueryUserId,
} from "../query/query";
import { ORGANIZATION_SPACES_STORAGE_KEY, rpc, selectedSpaceId, selectSpace } from "../query/rpc";

export type Organization = OrganizationList["organizations"][number];

/** Every organization read is keyed under this, after the user. */
const ORGANIZATIONS_KEY = "organizations";

/** Organizations belong to the user, not to a Space, so their list is cached once per user. */
export function organizationsQuery(userId: string | null) {
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, ORGANIZATIONS_KEY],
    queryFn: () => rpc.organizations.list(),
  });
}

export function useOrganizations() {
  const userId = useQueryUserId();
  // The pre-app pages (onboarding, plan choice) also read it, so it names its client.
  const { data } = useQuery(
    { ...organizationsQuery(userId), enabled: Boolean(userId) },
    queryClient,
  );
  const organizations = data?.organizations ?? [];
  const spaceId = selectedSpaceId();
  const activeOrganizationId =
    organizationOfSpace(organizations, spaceId)?.id ?? data?.activeOrganizationId ?? null;
  return { organizations, activeOrganizationId };
}

type SettingsSpace = Pick<Space, "id" | "inboxOrganizationId" | "inboxOrganization" | "paused"> & {
  isDefault?: boolean;
};

/** Guest Spaces appear alongside the active organization but cannot anchor a new private Space. */
export function spaceSettingsScope<T extends SettingsSpace>(
  spaces: T[],
  edited: T | null,
  activeOrganizationId: string | null,
  currentSpaceId: string | undefined,
  organizations: readonly Organization[],
) {
  // The switcher's spaceIds include guests. Only its default is guaranteed to belong to the organization.
  function memberOrganization(space: SettingsSpace) {
    return (
      space.inboxOrganizationId ??
      space.inboxOrganization?.id ??
      organizations.find((org) => org.defaultSpaceId === space.id)?.id
    );
  }

  const editedOrganization = edited && memberOrganization(edited);
  const organizationId = editedOrganization ?? activeOrganizationId;
  const visible = spaces.filter(
    (space) => !memberOrganization(space) || memberOrganization(space) === organizationId,
  );
  const members = visible.filter(
    (space) => !space.paused && memberOrganization(space) === organizationId,
  );
  const target =
    members.find((space) => space.id === edited?.id) ??
    members.find((space) => space.id === currentSpaceId) ??
    members[0] ??
    (organizationId === null
      ? visible.find((space) => space.isDefault && !space.paused)
      : undefined);
  return { spaces: visible, creationSpaceId: target?.id };
}

function lastSpaces(): Record<string, string> {
  try {
    const saved = JSON.parse(window.localStorage.getItem(ORGANIZATION_SPACES_STORAGE_KEY) ?? "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

function rememberSpace(organizationId: string, spaceId: string) {
  try {
    window.localStorage.setItem(
      ORGANIZATION_SPACES_STORAGE_KEY,
      JSON.stringify({ ...lastSpaces(), [organizationId]: spaceId }),
    );
  } catch {
    // Without storage the organization opens at its default Space next time.
  }
}

/** The Space last used in the organization on this device, or its default once that is gone. */
export function landingSpaceId(organization: Organization): string {
  return organizationLandingSpaceId(organization, lastSpaces());
}

/**
 * Called as the selection moves from one Space to another. Crossing into another organization
 * remembers where the user was in the one being left and drops its Space queries other than the
 * saved bootstrap seed and last chat, so switching back paints from cache while refreshing.
 */
export async function leaveOrganization(
  userId: string | null,
  fromSpaceId: string | null | undefined,
  toSpaceId: string,
): Promise<void> {
  if (!fromSpaceId || fromSpaceId === toSpaceId) return;
  // A link into another organization can arrive before the list has loaded.
  const organizations =
    (await queryClient.ensureQueryData(organizationsQuery(userId)).catch(() => undefined))
      ?.organizations ?? [];
  const from = organizationOfSpace(organizations, fromSpaceId);
  const to = organizationOfSpace(organizations, toSpaceId);
  if (!from || !to || from.id === to.id) return;
  rememberSpace(from.id, fromSpaceId);
  // The departing shell saves its Space's seed as it unmounts, so this runs after it.
  window.setTimeout(() => {
    const current = selectedSpaceId();
    if (current && from.spaceIds.includes(current)) return;
    for (const spaceId of from.spaceIds) {
      const preserved = new Set([
        hashKey(spaceSeedKey(userId, spaceId)),
        hashKey(lastChatKey(userId, spaceId)),
      ]);
      queryClient.removeQueries({
        queryKey: spaceQueries(userId, spaceId).key(),
        predicate: ({ queryKey }) => !preserved.has(hashKey(queryKey)),
      });
    }
    queryClient.removeQueries({ queryKey: spaceQueries(userId, null).key() });
  }, 0);
}

type OpenSpaceChat = (spaceId: string, path: string) => void;

/**
 * Moves to a Space that may be in another organization: in place inside the shell, by loading the
 * page outside it. False when the Space could not be selected.
 */
export async function openOrganizationSpace(
  userId: string | null,
  spaceId: string,
  path: string,
  openSpaceChat?: OpenSpaceChat,
): Promise<boolean> {
  if (openSpaceChat) {
    openSpaceChat(spaceId, path);
    return true;
  }
  await leaveOrganization(userId, selectedSpaceId(), spaceId);
  if (!selectSpace(spaceId)) return false;
  window.location.assign(path);
  return true;
}

export function switchOrganization(
  userId: string | null,
  target: Organization,
  openSpaceChat?: OpenSpaceChat,
): Promise<boolean> {
  return openOrganizationSpace(
    userId,
    landingSpaceId(target),
    openSpaceChat ? "/app" : "/",
    openSpaceChat,
  );
}

/** An organization's members and, for its owner and admins, pending invitations. */
export function organizationMembersQuery(userId: string | null, organizationId: string) {
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, ORGANIZATIONS_KEY, organizationId, "members"],
    queryFn: () => rpc.organizations.members.list({ organizationId }),
  });
}

/**
 * Refreshes organization lists, billing settings and computer sizes on screens showing them.
 */
export function organizationsChanged(client = queryClient): Promise<void> {
  return refreshQueriesAfterSignal<QueryFilters>(client, {
    predicate: ({ queryKey }) =>
      queryKey[1] === ORGANIZATIONS_KEY ||
      (Array.isArray(queryKey[0]) &&
        (queryKey[0].slice(-2).join(".") === "billing.status" ||
          [
            "organizations.vault.settings",
            "models.organizationConnections.available",
            "cloudComputers.size.get",
          ].includes(queryKey[0].slice(-3).join(".")))),
  });
}

/** On a roster signal, someone in several organizations re-reads which ones have unread chats. */
export function organizationUnreadMayHaveChanged(client = queryClient): Promise<void> {
  return client.invalidateQueries({
    predicate: ({ queryKey, state }) =>
      queryKey.length === 2 &&
      queryKey[1] === ORGANIZATIONS_KEY &&
      hasMultipleOrganizations(state.data as OrganizationList | undefined),
  });
}
