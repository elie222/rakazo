import type { ApiRequestContext } from "../../api/api";
import { captureApiRequestContext, rpc } from "../../api/api";
import type { MobileBot, MobileGroup } from "../../api/mobile-types";

/** Archived bots and groups load independently, so one failing list doesn't hide the other. */
export async function loadArchivedChats(
  signal?: AbortSignal,
  requestContext?: ApiRequestContext,
): Promise<{
  bots: MobileBot[] | null;
  groups: MobileGroup[] | null;
  error: unknown;
}> {
  const options = requestContext
    ? { signal, requestContext, skipSpaceAuthRecovery: true }
    : { signal };
  const [bots, groups] = await Promise.allSettled([
    rpc("bots/listArchived", {}, options),
    rpc("groups/listArchived", {}, options),
  ]);
  return {
    bots: bots.status === "fulfilled" ? bots.value : null,
    groups: groups.status === "fulfilled" ? groups.value : null,
    error: [bots, groups].find((result) => result.status === "rejected")?.reason,
  };
}

/** A list that failed to load keeps its last known count. */
export function archivedChatCounts(
  previous: { bots: number; groups: number },
  loaded: { bots: unknown[] | null; groups: unknown[] | null },
): { bots: number; groups: number } {
  return {
    bots: loaded.bots?.length ?? previous.bots,
    groups: loaded.groups?.length ?? previous.groups,
  };
}

const changeListeners = new Set<() => void>();

/** Archiving, restoring or deleting an archived chat changes the inbox's archived count. */
export function notifyArchivedChatsChanged() {
  for (const listener of changeListeners) listener();
}

export function onArchivedChatsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** Scope both the footer count and the archive to the selected organization. */
export async function loadArchivedChatsBySpace(signal?: AbortSignal, organizationId?: string) {
  try {
    const context = await captureApiRequestContext();
    const navigation = await rpc(
      "spaces/list",
      { inbox: true },
      { signal, requestContext: context },
    );
    let visible = navigation.spaces;
    if (organizationId) {
      if (visible.some((space) => space.inboxOrganization)) {
        visible = visible.filter((space) => space.inboxOrganization?.id === organizationId);
      } else {
        // A filtered archive can outlive the preference that supplied its organization labels.
        const list = await rpc("organizations/list", {}, { signal, requestContext: context });
        const active = list.organizations.find(
          (org) => org.id === organizationId && org.id === list.activeOrganizationId,
        );
        visible = visible.filter((space) => active?.spaceIds.includes(space.id));
      }
    }
    const loaded = await Promise.all(
      visible.map(async (space) => {
        const loaded = await loadArchivedChats(signal, {
          ...context,
          headers: { ...context.headers, "x-rakazo-space-id": space.id },
        });
        return {
          spaceId: space.id,
          bots: loaded.bots?.map((bot) => ({ ...bot, spaceId: space.id })) ?? null,
          groups: loaded.groups?.map((group) => ({ ...group, spaceId: space.id })) ?? null,
          error: loaded.error,
        };
      }),
    );
    return { spaces: loaded, error: loaded.find((list) => list.error)?.error };
  } catch (error) {
    return { spaces: null, error };
  }
}

/** Refreshes the successful Spaces and keeps the last rows for a failed Space. */
export function mergeArchivedRows<T extends { spaceId?: string }>(
  previous: T[] | null,
  spaces: readonly { spaceId: string; rows: T[] | null }[],
): T[] | null {
  if (previous === null && spaces.length && spaces.every(({ rows }) => rows === null)) return null;
  return spaces.flatMap(
    ({ spaceId, rows }) => rows ?? previous?.filter((row) => row.spaceId === spaceId) ?? [],
  );
}
