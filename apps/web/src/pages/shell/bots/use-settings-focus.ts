import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useSpaceQueries } from "../../../lib/query/query";

/** Whether Settings is open, and how a link to the model or the approval rules gets there. */
export function useSettingsFocus({
  botId,
  view,
  focusModel,
  focusRules,
}: {
  botId: string;
  view: string;
  focusModel: number;
  focusRules: number;
}) {
  const modelRef = useRef<HTMLDivElement>(null);
  const rulesRef = useRef<HTMLDivElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The link opens Settings first and goes there once Settings is shown: a control inside a
  // hidden section cannot take focus.
  const focusPending = useRef(false);
  useEffect(() => {
    if ((focusModel || focusRules) && view === "settings") {
      focusPending.current = true;
      setSettingsOpen(true);
    }
  }, [view, focusModel, focusRules]);
  const queries = useSpaceQueries();
  const rulesInput = { scope: { botId } };
  const rulesQuery = useQuery(
    queries.approvalRules.list.queryOptions({ input: rulesInput, enabled: Boolean(focusRules) }),
  );
  // Until the rules load, too little may follow them to bring them to the top.
  const rulesLoading = Boolean(focusRules) && rulesQuery.isPending;
  useEffect(() => {
    if (!settingsOpen || rulesLoading || !focusPending.current) return;
    focusPending.current = false;
    if (focusRules) {
      // While the panel still slides open, its narrow width wraps everything above the rules.
      const sliding = rulesRef.current?.closest("aside")?.getAnimations() ?? [];
      void Promise.allSettled(sliding.map((animation) => animation.finished)).then(() =>
        rulesRef.current?.scrollIntoView(),
      );
      return;
    }
    modelRef.current?.scrollIntoView?.({ block: "nearest" });
    modelRef.current?.querySelector<HTMLElement>('[id$="-model"]')?.focus();
  }, [settingsOpen, rulesLoading, view, focusModel, focusRules]);
  return { modelRef, rulesRef, settingsOpen, setSettingsOpen };
}
