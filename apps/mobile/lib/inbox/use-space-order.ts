import { inSpaceOrder, reorderBotTo } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Dispatch, SetStateAction } from "react";
import { useMemo, useRef } from "react";
import type { MobileSpace } from "../api/mobile-types";
import { useSave } from "../query/query";

/** The Spaces in this person's order, showing a move from the tap until the inbox has read it back. */
export function useSpaceOrder({
  spaces,
  setSpaces,
  loadBots,
  onFailed,
}: {
  spaces: MobileSpace[];
  setSpaces: Dispatch<SetStateAction<MobileSpace[]>>;
  loadBots: () => Promise<unknown>;
  onFailed: (error: unknown) => void;
}) {
  const { run, pending, input } = useSave({
    save: async (spaceIds: string[], send) => {
      await send("spaces/reorder", { spaceIds });
      // Kept even if the reload fails. The save stays pending over the reload, so a load that was
      // already on its way cannot bring the old order back.
      setSpaces((current) => inSpaceOrder(current, spaceIds));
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
      if (moved !== spaces) run(moved.map((space) => space.id));
    };
  }, [pending]);
  const ordered = useMemo(
    () => (pending && input ? inSpaceOrder(spaces, input) : spaces),
    [spaces, pending, input],
  );
  return { spaces: ordered, moveSpace };
}
