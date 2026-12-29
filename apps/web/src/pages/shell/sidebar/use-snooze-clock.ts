import { useChatWakeTimer } from "@rakazo/chat-ui/hooks";
import { useMemo } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

type Snoozeable = { snoozedUntil?: string | null };

export function useSnoozeClock(chats: Iterable<Snoozeable>) {
  const { now, tick, hasWake } = useChatWakeTimer(chats);
  useEventListener(window, "focus", () => {
    if (hasWake) tick();
  });
  return now;
}

export function useSpaceSnoozeClock(
  bots: readonly Snoozeable[],
  groups: readonly Snoozeable[],
  spaces: readonly { bots: readonly Snoozeable[]; groups: readonly Snoozeable[] }[],
) {
  const chats = useMemo(
    () => [...bots, ...groups, ...spaces.flatMap((s) => [...s.bots, ...s.groups])],
    [bots, groups, spaces],
  );
  return useSnoozeClock(chats);
}
