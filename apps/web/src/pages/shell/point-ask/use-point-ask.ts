import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import type { PointAskUi } from "./point-ask-lazy";
import { loadPointAskUi } from "./point-ask-lazy";

const initial: RakazoDesktopPointAskState = {
  phase: "picking",
  botId: null,
  session: 0,
  sources: [],
};

export function pointDefaultBot(
  bots: readonly Pick<Bot, "id" | "conversationMode" | "updatedAt">[],
  activeBotId: string | undefined,
): string | null {
  const active = bots.find((bot) => bot.id === activeBotId);
  if (active?.conversationMode === "private") return active.id;
  const latest = bots
    .filter((bot) => bot.conversationMode === "private")
    .reduce<(typeof bots)[number] | null>(
      (best, bot) => (best && best.updatedAt >= bot.updatedAt ? best : bot),
      null,
    );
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
  const [state, setState] = useState(initial);
  const [ui, setUi] = useState<PointAskUi | null>(null);
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(new Map());
  const [since, setSince] = useState<{ botId: string | null; seq: number } | null>(null);
  const latest = useRef(initial);
  const list = bridge ? roster : null;
  const bots = useMemo(
    () => list?.filter((bot) => !bot.archivedAt && bot.conversationMode === "private") ?? [],
    [list],
  );
  const choices = useMemo(
    () =>
      bots.map(({ id, name, color }) => {
        const look = parseBotAvatarValue(color);
        return {
          id,
          name,
          color: look.kind === "shape" || look.kind === "color" ? look.color : "",
        };
      }),
    [bots],
  );
  const owner = me ? JSON.stringify([me.userId, me.spaceId]) : null;
  const firstOwner = useRef(owner);
  firstOwner.current ??= owner;
  const validOwner = useRef(false);
  validOwner.current = owner !== null && owner === firstOwner.current;
  const current = state.botId ? null : pointDefaultBot(bots, activeBotId);
  useEffect(() => {
    if (!bridge) return;
    if (owner && validOwner.current) void bridge.setBots(choices, current, owner);
    else if (firstOwner.current) void bridge.close();
  }, [bridge, choices, current, owner]);
  useEffect(() => {
    if (bridge) void loadPointAskUi().then(setUi);
  }, [bridge]);
  useEffect(
    () => (bridge && ui ? ui.feed({ bridge, latest, initial }, setState) : undefined),
    [bridge, ui],
  );
  const selected = bots.find((bot) => bot.id === state.botId);
  useEffect(() => {
    if (selected && selected.id !== activeBotId && state.phase !== "panel")
      navigate(`/app/${selected.id}`);
  }, [selected, activeBotId, navigate, state.phase]);
  if (!bridge) return null;
  const active = bots.find((bot) => bot.id === activeBotId);
  return {
    ...ui,
    live: live && me?.phoneCallsEnabled,
    bridge,
    state,
    bots,
    active,
    open: (id: string) => {
      if (owner && bots.some((bot) => bot.id === id)) {
        void bridge.setBots(choices, id, owner);
        if (state.phase === "panel") navigate(`/app/${id}`);
      }
    },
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
            setSince,
            setIcons,
          })
        : false,
  };
}

export type PointAsk = NonNullable<ReturnType<typeof usePointAsk>> & { sending: boolean };
