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
  return activeBotId ? null : (latest?.id ?? null);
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
  // Pin the recipient when picking starts. Resuming an open panel increments
  // the desktop session but retains its selected bot and grant.
  const intended = useRef<{ session: number; id?: string }>({ session: 0 });
  if (
    activated &&
    intended.current.session !== state.session &&
    (!state.botId || !intended.current.session)
  )
    intended.current = { session: state.session, id: activeBotId };
  if (activated && !state.botId && !intended.current.id && activeBotId)
    intended.current.id = activeBotId;
  const membership = spaceQueries(
    me?.userId ?? null,
    spaceId ?? null,
  ).spaces.members.list.queryOptions({
    input: { spaceId: spaceId ?? "" },
  });
  const members = useQuery({
    ...membership,
    // A mention lookup may already be in flight before activation. Keep the
    // Members prefix for invalidation, but never reuse that request for a pick.
    queryKey: [...membership.queryKey, "point-ask", intended.current.session],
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
  const [override, setOverride] = useState<{ session: number; id: string } | null>(null);
  const intendedId = activated ? intended.current.id : activeBotId;
  const requested = override?.session === state.session ? override.id : intendedId;
  const current = state.botId
    ? null
    : pointDefaultBot(bots, requested, Boolean(sharedPointAskGrant));
  const checking = (hasShared && !members.isSuccess) || members.fetchStatus !== "idle";
  const needsMembership = !bots.some(
    (bot) => bot.id === requested && bot.conversationMode === "private",
  );
  const waiting = !state.botId && ((needsMembership && checking) || Boolean(requested && !current));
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
    destinationError: members.isError,
    choosePrivate: (id: string) => {
      if (bots.some((bot) => bot.id === id && bot.conversationMode === "private"))
        setOverride({ session: state.session, id });
    },
    retryDestination:
      waiting && !members.isPending && members.fetchStatus === "idle"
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
