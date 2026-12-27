import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import { spaceQueries } from "../../../lib/query/query";
import type { PointAskUi } from "./point-ask-lazy";
import { loadPointAskUi } from "./point-ask-lazy";

const initial: RakazoDesktopPointAskState = {
  phase: "picking",
  botId: null,
  session: 0,
  sources: [],
};

function pointBotAllowed(bot: Pick<Bot, "conversationMode">, allowShared: boolean) {
  return bot.conversationMode === "private" || (allowShared && bot.conversationMode === "shared");
}

export function pointDefaultBot(
  bots: readonly Pick<Bot, "id" | "conversationMode" | "updatedAt">[],
  activeBotId: string | undefined,
  allowShared = false,
): string | null {
  let latest: (typeof bots)[number] | undefined;
  for (const bot of bots) {
    if (!pointBotAllowed(bot, allowShared)) continue;
    if (bot.id === activeBotId) return bot.id;
    if (!latest || bot.updatedAt > latest.updatedAt) latest = bot;
  }
  return latest?.id ?? null;
}

export function usePointAsk({
  bots: roster,
  activeBotId,
  navigate,
  me,
  live,
}: {
  bots: readonly Bot[];
  activeBotId: string | undefined;
  navigate: (path: string) => void;
  live?: boolean;
  me: Me | null | undefined;
}) {
  const bridge = desktopBridge()?.pointAsk;
  const spaceId = me?.spaceId;
  const [state, setState] = useState(initial);
  const hasShared = roster.some((bot) => !bot.archivedAt && bot.conversationMode === "shared");
  // Spare windows register ownership for Live, but their cached Members
  // result predates the pick. Enable a fresh read on ordinary activation.
  const activated = state.session > 0 && !state.startLive;
  const members = useQuery({
    ...spaceQueries(me?.userId ?? null, spaceId ?? null).spaces.members.list.queryOptions({
      input: { spaceId: spaceId ?? "" },
    }),
    staleTime: 0,
    enabled: Boolean(bridge && spaceId && activated && hasShared),
  });
  const sharedPointAskGrant = members.isSuccess ? members.data.sharedPointAskGrant : null;
  const [ui, setUi] = useState<PointAskUi | null>(null);
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(new Map());
  const [since, setSince] = useState<{ botId: string | null; seq: number } | null>(null);
  const latest = useRef(initial);
  const list = bridge ? roster : null;
  const bots = useMemo(
    () =>
      list?.filter(
        (bot) => !bot.archivedAt && pointBotAllowed(bot, Boolean(sharedPointAskGrant)),
      ) ?? [],
    [list, sharedPointAskGrant],
  );
  const choices = useMemo(
    () =>
      bots.map(({ id, name, color, threadId, conversationMode }) => {
        const look = parseBotAvatarValue(color);
        return {
          id,
          destination: JSON.stringify([
            threadId,
            conversationMode,
            conversationMode === "shared" ? sharedPointAskGrant : null,
          ]),
          name,
          color: look.kind === "shape" || look.kind === "color" ? look.color : "",
        };
      }),
    [bots, sharedPointAskGrant],
  );
  const owner = me ? JSON.stringify([me.userId, me.spaceId]) : null;
  const firstOwner = useRef(owner);
  firstOwner.current ??= owner;
  const validOwner = useRef(false);
  validOwner.current = owner !== null && owner === firstOwner.current;
  // Do not silently move a pending selection across a mode, thread or consent change.
  const destination = useRef<{ session: number; botId: string; key: string } | null>(null);
  const selected = choices.find((bot) => bot.id === state.botId);
  if (!state.botId) destination.current = null;
  else if (selected) {
    const key = selected.destination;
    if (destination.current?.session !== state.session || destination.current.botId !== selected.id)
      destination.current = { session: state.session, botId: selected.id, key };
    else if (destination.current.key !== key) validOwner.current = false;
  } else if (destination.current) validOwner.current = false;
  const current = state.botId
    ? null
    : pointDefaultBot(bots, activeBotId, Boolean(sharedPointAskGrant));
  const needsEligibility =
    hasShared &&
    !state.botId &&
    !roster.some(
      (bot) => bot.id === activeBotId && !bot.archivedAt && bot.conversationMode === "private",
    );
  const waiting =
    needsEligibility && (!activated || !members.isSuccess || members.fetchStatus !== "idle");
  // Even with a null default the desktop chooses the first listed bot.
  const hold = waiting || (!activated && hasShared && !state.botId);
  useEffect(() => {
    if (!bridge) return;
    // Register ownership immediately for Live. No implicit bot until the
    // refresh settles, even if the preloaded panel has cached Members data.
    if (owner && validOwner.current)
      void bridge.setBots(hold ? [] : choices, hold ? null : current, owner);
    else if (firstOwner.current) void bridge.close();
  }, [bridge, choices, current, owner, hold]);
  useEffect(() => {
    if (bridge) void loadPointAskUi().then(setUi);
  }, [bridge]);
  useEffect(
    () => (bridge && ui ? ui.feed({ bridge, latest, initial }, setState) : undefined),
    [bridge, ui],
  );
  if (!bridge) return null;
  const active = bots.find((bot) => bot.id === activeBotId);
  return {
    ...ui,
    awaitingDestination: waiting && activated,
    retryDestination:
      waiting && members.isError && members.fetchStatus === "idle"
        ? () => void members.refetch()
        : undefined,
    live:
      live && me?.phoneCallsEnabled && (state.startLive || active?.conversationMode === "private"),
    bridge,
    state,
    bots,
    active,
    owner,
    choices,
    navigate,
    icons,
    since: since && since.botId === activeBotId ? since.seq : null,
    send: () =>
      ui
        ? ui.sendStart(state, {
            bridge,
            latest,
            initial,
            validOwner,
            activeBotId,
            ownChat: active?.conversationMode === "private",
            sharedPointAskGrant:
              active?.conversationMode === "shared"
                ? (sharedPointAskGrant ?? undefined)
                : undefined,
            setSince,
            setIcons,
          })
        : false,
  };
}

export type PointAsk = NonNullable<ReturnType<typeof usePointAsk>> & { sending: boolean };
