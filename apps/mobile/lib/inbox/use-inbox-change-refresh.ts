import { bestEffort } from "@rakazo/logging/best-effort";
import { useEffect, useRef } from "react";
import { onInboxChanged } from "./inbox-changes";

/**
 * Refreshes an inbox when it changes. Chats and Activity each keep an inbox mounted, so one that is
 * out of sight only notes the change and refreshes once it shows, instead of both reading at once.
 */
export function useRefreshOnInboxChange(refresh: () => Promise<unknown>, shown: boolean): void {
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const missed = useRef(false);
  useEffect(
    () =>
      onInboxChanged(() => {
        if (shownRef.current) void bestEffort("Refresh the inbox after a change", refresh());
        else missed.current = true;
      }),
    [refresh],
  );
  useEffect(() => {
    if (!shown || !missed.current) return;
    missed.current = false;
    void bestEffort("Refresh the inbox after a missed change", refresh());
  }, [shown, refresh]);
}
