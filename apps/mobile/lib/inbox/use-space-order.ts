import { inSpaceOrder, reorderBotTo } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useMemo, useRef } from "react";
import type { MobileSpace } from "../api/mobile-types";
import { useSave } from "../query/query";
import { ACCOUNT_SETTINGS } from "../query/settings-target";

function visibleIds(spaces: readonly MobileSpace[], organizationId: string | undefined) {
  return (
    organizationId === undefined
      ? spaces
      : spaces.filter((space) => space.inboxOrganization?.id === organizationId)
  ).map((space) => space.id);
}

/** The Spaces in this person's order, showing a move from the tap until the inbox has read it back. */
export function useSpaceOrder({
  spaces,
  setSpaces,
  loadBots,
  onFailed,
  inboxRequestId,
}: {
  spaces: MobileSpace[];
  setSpaces: Dispatch<SetStateAction<MobileSpace[]>>;
  loadBots: () => Promise<unknown>;
  onFailed: (error: unknown) => void;
  /** The inbox's read counter; advancing it drops a read that was already on its way. */
  inboxRequestId: RefObject<number>;
}) {
  const { run, pending, input } = useSave({
    // The order belongs to the account, so switching Space in the same organization keeps the
    // move pending and still reports its outcome.
    target: ACCOUNT_SETTINGS,
    save: async (spaceIds: string[], send) => {
      await send("spaces/reorder", { spaceIds });
      // Kept even if the reload fails. The save stays pending over the reload, so a load that was
      // already on its way cannot bring the old order back.
      setSpaces((current) => inSpaceOrder(current, spaceIds));
      // A read already on its way would publish the old order; make it stale before reloading.
      inboxRequestId.current += 1;
      await bestEffort("reload inbox after moving a Space", loadBots());
    },
    onFailed,
  });
  const latest = useRef({ spaces, run });
  latest.current = { spaces, run };
  // The row renderer is memoized on this, so it changes only when a save starts or ends.
  const moveSpace = useMemo(() => {
    if (pending) return undefined;
    return (sourceId: string, targetId: string) => {
      const { spaces, run } = latest.current;
      const moved = reorderBotTo(spaces, sourceId, targetId);
      if (moved !== spaces) {
        // A filtered inbox shows one organization, so only its Spaces are reordered; another
        // organization's order stays as it is.
        const organizationId = spaces.find((space) => space.id === sourceId)?.inboxOrganization?.id;
        run(visibleIds(moved, organizationId));
      }
    };
  }, [pending]);
  const ordered = useMemo(
    () => (pending && input ? inSpaceOrder(spaces, input) : spaces),
    [spaces, pending, input],
  );
  return { spaces: ordered, moveSpace };
}
