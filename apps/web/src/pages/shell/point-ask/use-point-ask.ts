import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { parseBotAvatarValue } from "@rakazo/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";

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
  return latest?.id ?? active?.id ?? null;
}

export function usePointAsk({
  bots: roster,
  activeBotId,
  navigate,
  me,
}: {
  bots: readonly Bot[];
  activeBotId: string | undefined;
  navigate: (path: string) => void;
  me: Me | null | undefined;
}) {
  const bridge = desktopBridge()?.pointAsk;
  const [state, setState] = useState(initial);
  const [icons, setIcons] = useState<ReadonlyMap<string, string>>(new Map());
  const [since, setSince] = useState<{ botId: string | null; seq: number } | null>(null);
  const latest = useRef(initial);
  const read = useRef(() => {});
  const list = bridge ? roster : null;
  const bots = useMemo(() => list?.filter((bot) => !bot.archivedAt) ?? [], [list]);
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
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    function receive(next: RakazoDesktopPointAskState) {
      if (!live || next.session < latest.current.session) return;
      latest.current = next;
      setState(next);
    }
    const off = bridge.onState(receive);
    read.current = () => void bridge.state().then((now) => now && receive(now));
    read.current();
    return () => {
      live = false;
      latest.current = initial;
      off();
    };
  }, [bridge]);
  useEventListener(bridge ? document : null, "visibilitychange", () => read.current());
  useEventListener(bridge ? window : null, "focus", () => read.current());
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
  const selected = bots.find((bot) => bot.id === state.botId);
  useEffect(() => {
    if (selected && selected.id !== activeBotId && state.phase !== "panel")
      navigate(`/app/${selected.id}`);
  }, [selected, activeBotId, navigate, state.phase]);
  if (!bridge) return null;
  const open = (id: string) => {
    if (owner && bots.some((bot) => bot.id === id)) {
      void bridge.setBots(choices, id, owner);
      if (state.phase === "panel") navigate(`/app/${id}`);
    }
  };
  const active = bots.find((bot) => bot.id === activeBotId);
  return {
    bridge,
    state,
    bots,
    active,
    open,
    icons,
    since: since && since.botId === activeBotId ? since.seq : null,
    sent: (picked: RakazoDesktopPointAskState, seq: number | undefined) => {
      if (latest.current.session !== picked.session) return;
      latest.current = initial;
      const more = picked.phase === "panel";
      if (!more)
        setSince(seq === undefined ? null : { botId: picked.botId ?? activeBotId ?? null, seq });
      setIcons(
        (known) =>
          new Map([
            ...(more ? known : []),
            ...picked.sources.flatMap(({ source, icon }): [string, string][] =>
              icon ? [[source.app, icon]] : [],
            ),
          ]),
      );
      void bridge.sent(picked.session);
    },
    isCurrent: (picked: RakazoDesktopPointAskState) => {
      const next = latest.current;
      return (
        validOwner.current &&
        next.phase === picked.phase &&
        next.session === picked.session &&
        next.botId === picked.botId &&
        next.sources.length === picked.sources.length &&
        next.sources.every(({ key }, i) => key === picked.sources[i]?.key)
      );
    },
  };
}

export type PointAsk = NonNullable<ReturnType<typeof usePointAsk>> & { sending: boolean };
