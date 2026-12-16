import { useLingui } from "@lingui/react/macro";
import type { Space } from "@rakazo/contracts";
import { inSpaceOrder, reorderBotTo } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { toast } from "@rakazo/ui-web";
import { useMutation } from "@tanstack/react-query";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useMemo, useRef } from "react";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";

/** Moves a Space among the person's own order, showing the move until the server confirms it. */
export function useSpaceOrder({
  rpc,
  spaces,
  setSpaces,
  refreshBots,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  spaces: Space[];
  setSpaces: Dispatch<SetStateAction<Space[]>>;
  refreshBots: () => Promise<void>;
}) {
  const { t } = useLingui();
  // useSave drops a second save while one is running, so quick moves queue in a scoped mutation.
  const mutation = useMutation(
    {
      scope: { id: "spaces-reorder" },
      mutationFn: (spaceIds: string[]) => rpc.spaces.reorder({ spaceIds }),
      onSuccess: (_result, spaceIds) => {
        setSpaces((current) => inSpaceOrder(current, spaceIds));
        void bestEffort("refresh roster after moving a space", refreshBots());
      },
      onError: (error) => {
        toast.error(errorText(error, t`Could not save`));
        void bestEffort("refresh roster after moving a space", refreshBots());
      },
    },
    queryClient,
  );
  const pendingIds = mutation.isPending ? mutation.variables : undefined;
  const orderedSpaces = useMemo(
    () => (pendingIds ? inSpaceOrder(spaces, pendingIds) : spaces),
    [pendingIds, spaces],
  );
  // A second move in the same tick must build on the first move's order, before a render lands.
  const latestOrderRef = useRef<readonly Space[]>(orderedSpaces);
  latestOrderRef.current = orderedSpaces;
  const { mutate } = mutation;
  const moveSpace = useCallback(
    (sourceId: string, targetId: string) => {
      const current = latestOrderRef.current;
      const reordered = reorderBotTo(current, sourceId, targetId);
      if (reordered === current) return;
      latestOrderRef.current = reordered;
      mutate(reordered.map((space) => space.id));
    },
    [mutate],
  );
  return { spaces: orderedSpaces, moveSpace };
}
