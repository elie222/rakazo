import { useChatWakeTimer } from "@rakazo/chat-ui/hooks";
import { useEffect } from "react";
import { AppState } from "react-native";

export function useSnoozeClock(chats: Iterable<{ snoozedUntil?: string | null }>) {
  const { now, tick } = useChatWakeTimer(chats);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") tick();
    });
    return () => subscription.remove();
  }, [tick]);
  return now;
}
