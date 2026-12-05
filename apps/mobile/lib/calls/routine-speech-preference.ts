import * as SecureStore from "expo-secure-store";

const key = (botId: string) => `rakazo.call-routine-replies.${botId}`;

/** Whether calls with this bot say its webhook replies, on this phone. Off until turned on. */
export async function loadRoutineSpeech(botId: string): Promise<boolean> {
  return (await SecureStore.getItemAsync(key(botId))) === "on";
}

export async function saveRoutineSpeech(botId: string, enabled: boolean): Promise<void> {
  if (enabled) await SecureStore.setItemAsync(key(botId), "on");
  else await SecureStore.deleteItemAsync(key(botId));
}
