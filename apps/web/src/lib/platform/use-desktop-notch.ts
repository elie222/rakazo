import { useLingui } from "@lingui/react/macro";
import type { Bot, Group, Space } from "@rakazo/contracts";
import { notchState } from "@rakazo/core";
import { activityPreview } from "@rakazo/i18n/activity";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQuery } from "@tanstack/react-query";
import { startTransition, useEffect, useMemo, useReducer, useRef } from "react";
import { webLogoAvatarActivity } from "../bots/logo-avatar-activity";
import { useSpaceQueries } from "../query/query";
import { desktopBridge } from "./desktop";
import { notchPreference } from "./notch-preference";
import { notchThumbnail } from "./notch-thumbnail";

/** Pushes the Working and Needs you chats to the desktop Notch when the user turned it on. */
export function useDesktopNotch({
  userId,
  bots,
  groups,
  spaceId,
  spaces,
  now,
}: {
  userId: string | undefined;
  bots: Bot[];
  groups: Group[];
  spaceId: string | undefined;
  /** Every Space, as the sidebar already loaded them: the other Spaces' chats come from here. */
  spaces: Space[];
  now: number;
}) {
  const { t, i18n } = useLingui();
  const notch = desktopBridge()?.notch;
  const turnedOn = notchPreference.use();
  const enabled = Boolean(notch && userId && spaceId && turnedOn);
  // The Activity page reads the same query, so realtime already keeps it fresh.
  const queries = useSpaceQueries();
  const { data, isPending } = useQuery({
    ...queries.runs.list.queryOptions({ input: { filter: "active" } }),
    enabled,
  });
  // A Pose or a photo thumbnail arriving later is a new state.
  const [revision, refresh] = useReducer((count: number) => count + 1, 0);
  // Every chat that needed the user in the last state, the rows past the eighth too.
  const previous = useRef<ReadonlySet<string> | null>(null);
  const composed = useMemo(() => {
    if (!enabled || !data || !spaceId) return null;
    const known = new Map<
      string,
      { color: string; avatarSet?: Bot["avatarSet"]; status: string }
    >();
    for (const bot of [...bots, ...spaces.flatMap((space) => space.bots)]) {
      if (!known.has(bot.id)) known.set(bot.id, bot);
    }
    for (const member of groups.flatMap((group) => group.members)) {
      if (!known.has(member.botId))
        known.set(member.botId, {
          color: member.color,
          avatarSet: member.avatarSet,
          status: member.status ?? "",
        });
    }
    const watched = new Map<string, { status: string; pose: string }>();
    const { state, waiting } = notchState({
      active: data.runs,
      bots,
      groups,
      spaceId,
      spaces,
      now,
      waitingLine: t`Needs you`,
      lineOf: activityPreview,
      avatarOf: (id) => {
        const bot = known.get(id);
        const status = bot?.status ?? "";
        const pose = webLogoAvatarActivity.getActivity(id, status);
        watched.set(id, { status, pose });
        const photo = bot?.color.startsWith("data:image/") ?? false;
        return {
          id,
          color: photo ? (notchThumbnail(bot?.color ?? "", refresh) ?? "") : (bot?.color ?? ""),
          ...(bot?.avatarSet && { avatarSet: bot.avatarSet }),
          pose,
        };
      },
      previous: previous.current,
    });
    return { state: { ...state, locale: i18n.locale }, waiting, watched };
    // `revision` stands for the thumbnails that were not ready the last time.
  }, [enabled, data, bots, groups, spaceId, spaces, now, t, i18n.locale, revision]);
  // The Pose of a bot in the Notch changes without the lists changing.
  const watched = useRef(composed?.watched);
  watched.current = composed?.watched;
  useEffect(() => {
    if (!notch) return;
    return webLogoAvatarActivity.subscribe(() => {
      for (const [id, { status, pose }] of watched.current ?? []) {
        if (webLogoAvatarActivity.getActivity(id, status) !== pose) {
          startTransition(refresh);
          return;
        }
      }
    });
  }, [notch]);
  const state = composed && composed.state.count > 0 ? composed.state : null;
  // After a Space switch the list is loading: the Notch keeps what it shows rather than blink.
  const loading = enabled && isPending;
  const sent = useRef("null");
  useEffect(() => {
    return () => {
      if (notch && sent.current !== "null") void bestEffort("Hide the notch", notch.set(null));
      sent.current = "null";
    };
  }, [notch]);
  useEffect(() => {
    // What the next state is compared with: nothing before the first, so none alerts.
    previous.current = composed?.waiting ?? null;
    const key = JSON.stringify(state);
    if (!notch || loading || sent.current === key) return;
    sent.current = key;
    void bestEffort("Update the notch", notch.set(state));
  }, [notch, state, composed, loading]);
}
