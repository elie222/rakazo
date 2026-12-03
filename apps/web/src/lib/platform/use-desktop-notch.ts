import { useLingui } from "@lingui/react/macro";
import type { Bot, Group } from "@rakazo/contracts";
import { notchState } from "@rakazo/core";
import { activityPreview } from "@rakazo/i18n/activity";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { useSpaceQueries } from "../query/query";
import { desktopBridge } from "./desktop";
import { notchPreference } from "./notch-preference";

/** Pushes the open Space's Working and Needs you chats to the desktop Notch when the user turned it on. */
export function useDesktopNotch({
  userId,
  bots,
  groups,
  now,
}: {
  userId: string | undefined;
  bots: Bot[];
  groups: Group[];
  now: number;
}) {
  const { t } = useLingui();
  const notch = desktopBridge()?.notch;
  const turnedOn = notchPreference.use();
  const enabled = Boolean(notch && userId && turnedOn);
  // The Activity page reads the same query, so realtime already keeps it fresh.
  const queries = useSpaceQueries();
  const { data } = useQuery({
    ...queries.runs.list.queryOptions({ input: { filter: "active" } }),
    enabled,
  });
  const state = useMemo(() => {
    if (!enabled || !data) return null;
    const next = notchState({
      active: data.runs,
      bots,
      groups,
      now,
      waitingLine: t`Needs you`,
      lineOf: activityPreview,
    });
    return next.count > 0 ? next : null;
  }, [enabled, data, bots, groups, now, t]);
  const sent = useRef("null");
  useEffect(() => {
    return () => {
      if (notch && sent.current !== "null") void bestEffort("Hide the notch", notch.set(null));
      sent.current = "null";
    };
  }, [notch]);
  useEffect(() => {
    const key = JSON.stringify(state);
    if (!notch || sent.current === key) return;
    sent.current = key;
    void bestEffort("Update the notch", notch.set(state));
  }, [notch, state]);
}
