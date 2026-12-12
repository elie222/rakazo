import type { EventSubscription } from "expo-modules-core";
import { requireOptionalNativeModule } from "expo-modules-core";

type LiveCallAudio = {
  startLiveCallAudio(id: string): Promise<void>;
  stopLiveCallAudio(id: string): Promise<void>;
  routeLiveCallAudio(id: string): Promise<void>;
  addListener(
    event: "onLiveCallInterrupted",
    listener: (event: { callId: string }) => void,
  ): EventSubscription;
};

export function liveCallAudio(): LiveCallAudio | null {
  const native = requireOptionalNativeModule<LiveCallAudio>("RakazoVoiceChat");
  return typeof native?.startLiveCallAudio === "function" &&
    typeof native.routeLiveCallAudio === "function" &&
    typeof native.stopLiveCallAudio === "function"
    ? native
    : null;
}
