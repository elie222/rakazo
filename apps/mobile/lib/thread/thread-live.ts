import type { RefObject } from "react";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";
import { getHapticsEnabled, hapticSuccess } from "../native/haptics";
import { noteRunCompleted } from "../platform/store-review";
import type { ThreadLiveIo, ThreadLiveSubscriptionOptions } from "./thread-live-subscription";
import { useThreadLiveSubscriptionWithIo } from "./thread-live-subscription";

const liveIo: ThreadLiveIo = {
  rpcHead: (target, options) => rpc("threads/head", target, options),
  rpcGet: (target) => rpc("threads/get", target),
  subscribeThread,
  currentSessionGeneration,
  errorText,
  getHapticsEnabled,
  hapticSuccess,
  noteRunCompleted,
};

/**
 * Streams the chat's live events while the app is in the foreground. Returning to the same chat
 * resumes from the last applied event, so pinned and expanded windows catch up without a gap;
 * another chat or session starts fresh. Returns whether the stream is connected right now.
 */
export function useThreadLiveSubscription(
  options: ThreadLiveSubscriptionOptions,
): RefObject<boolean> {
  return useThreadLiveSubscriptionWithIo(options, liveIo);
}
