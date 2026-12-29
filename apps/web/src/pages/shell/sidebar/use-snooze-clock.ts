import { useChatWakeTimer } from "@rakazo/chat-ui/hooks";
import { useEventListener } from "../../../lib/use-event-listener";

export function useSnoozeClock(chats: Iterable<{ snoozedUntil?: string | null }>) {
  const { now, tick } = useChatWakeTimer(chats);
  useEventListener(window, "focus", tick);
  return now;
}
