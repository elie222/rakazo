import { useLingui } from "@lingui/react/macro";
import type { Space } from "@rakazo/contracts";
import { inSpaceOrder, reorderBotTo } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { toast } from "@rakazo/ui-web";
import { useMutation } from "@tanstack/react-query";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { queryClient } from "../../../lib/query/query";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";

type PendingOrder = { spaceIds: string[] };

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
  const [pendingOrders, setPendingOrders] = useState<PendingOrder[]>([]);
  const ordersDuringBootstrap = useRef<string[][] | null>(null);
  // useSave drops a second save while one is running, so quick moves queue in a scoped mutation.
  const mutation = useMutation(
    {
      scope: { id: "spaces-reorder" },
      mutationFn: ({ spaceIds }: PendingOrder) => rpc.spaces.reorder({ spaceIds }),
      onSuccess: (_result, { spaceIds }) => {
        ordersDuringBootstrap.current?.push(spaceIds);
        setSpaces((current) => inSpaceOrder(current, spaceIds));
        void bestEffort("refresh roster after moving a space", refreshBots());
      },
      onError: (error) => {
        toast.error(errorText(error, t`Could not save`));
        void bestEffort("refresh roster after moving a space", refreshBots());
      },
      onSettled: (_data, _error, pending) => {
        setPendingOrders((current) => current.filter((order) => order !== pending));
      },
    },
    queryClient,
  );
  const orderedSpaces = useMemo(
    () => pendingOrders.reduce((current, order) => inSpaceOrder(current, order.spaceIds), spaces),
    [pendingOrders, spaces],
  );
  // A second move in the same tick must build on the first move's order, before a render lands.
  const latestOrderRef = useRef<readonly Space[]>(orderedSpaces);
  latestOrderRef.current = orderedSpaces;
  const { mutate } = mutation;
  const moveSpace = useCallback(
    (sourceId: string, targetId: string, visibleSpaceIds: readonly string[]) => {
      const current = latestOrderRef.current;
      // Filtered lists move and send only the Spaces they show, leaving hidden ones in place.
      const visible = new Set(visibleSpaceIds);
      const currentVisible = current.filter((space) => visible.has(space.id));
      const reordered = reorderBotTo(currentVisible, sourceId, targetId);
      if (reordered === currentVisible) return;
      const spaceIds = reordered.map((space) => space.id);
      const pending = { spaceIds };
      latestOrderRef.current = inSpaceOrder(current, spaceIds);
      setPendingOrders((orders) => [...orders, pending]);
      mutate(pending);
    },
    [mutate],
  );
  return { spaces: orderedSpaces, moveSpace, ordersDuringBootstrap };
}
