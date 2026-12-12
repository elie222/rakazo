import type { EventSubscription } from "expo-modules-core";
import { requireOptionalNativeModule } from "expo-modules-core";

/** The "Start Voice Chat" Shortcuts action, which opens a bot's chat and asks it to call, and the
 * Talk to Bot control, which also hangs up. */
const native = requireOptionalNativeModule<{
  takePendingVoiceChat(botId: string): boolean;
  setVoiceChatActive?(active: boolean): void;
  addListener(
    event: "onPendingVoiceChat" | "onEndVoiceChat",
    listener: () => void,
  ): EventSubscription;
}>("RakazoVoiceChat");

/** True once, when the action asked to call this bot. */
export function takeShortcutVoiceChat(botId: string): boolean {
  return native?.takePendingVoiceChat(botId) ?? false;
}

/** Covers a chat that was already open when the action ran. */
export function onShortcutVoiceChat(listener: () => void): () => void {
  const subscription = native?.addListener("onPendingVoiceChat", listener);
  return () => subscription?.remove();
}

/**
 * Keeps the Talk to Bot control in step with the call: it offers Hang Up while one is on, and its
 * second press ends the call through `hangUp`. Starts by saying no call is on, which clears a
 * flag left by an app that quit mid-call.
 */
export function startVoiceChatControl(call: {
  active: () => boolean;
  subscribe: (listener: () => void) => () => void;
  hangUp: () => void;
}): () => void {
  if (!native?.setVoiceChatActive) return () => undefined;
  const sync = () => native.setVoiceChatActive?.(call.active());
  sync();
  const stopWatching = call.subscribe(sync);
  const hangUps = native.addListener("onEndVoiceChat", call.hangUp);
  return () => {
    stopWatching();
    hangUps.remove();
  };
}
